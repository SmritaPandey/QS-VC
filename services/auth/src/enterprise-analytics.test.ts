import express from 'express';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { enterpriseAnalytics } from './enterprise-analytics.js';

it('checks a verified enterprise owner before reading scoped session occurrences', async () => {
    const tenantId = '9b987977-5835-416a-a8dd-cd3b8ece87d1';
    const day = { day: '2026-12-01', meetings: 2, attendance: 7, incompleteMeetings: 1, participantMinutes: 54 };
    const query = vi.fn(async (sql: string, values?: unknown[]) => ({
        rows: sql.includes('enterprise_workspace_role') ? (values?.[1] === 'owner' ? [{}] : [])
            : sql.includes('GROUP BY session_id') ? [day] : [],
    }));
    const db = { query, release: vi.fn() };
    const pool = { connect: async () => db } as unknown as Pool;
    const app = express();
    app.use(enterpriseAnalytics(async sub => ({ sub, tenantId }), pool));
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing listener');
        const request = (token: string, search: string) => fetch(`http://127.0.0.1:${address.port}/?${search}`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        expect((await request('member', 'days=30')).status).toBe(403);
        expect(query.mock.calls.some(([sql]) => sql.includes('GROUP BY session_id'))).toBe(false);
        expect((await request('owner', 'days=365')).status).toBe(400);
        const response = await request('owner', 'days=7&tenantId=other');
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ rows: [day] });
        expect(query).toHaveBeenCalledWith(expect.stringContaining('set_config'), [tenantId]);
        expect(query).toHaveBeenCalledWith(expect.stringContaining('GROUP BY session_id'), [tenantId, 7]);
    } finally {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
