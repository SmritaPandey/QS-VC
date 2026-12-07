import type { Request, RequestHandler, Response } from 'express';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { displaysRouter } from './displays.js';

const displayId = '05b3afe2-1781-4c1e-8b3d-13346488b6fd';
const oldSession = 'a3e18199-05e1-4d08-907d-33b62c683c06';
const user = { sub: '5bf4f79d-3084-4afe-b524-33864fbae2f9', tenantId: '8831ffd1-7ba7-421f-86ee-536182839d1a' };
const offer = { type: 'offer', sdp: 'v=0\r\n' };

function harness(authUrl?: string) {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
        if (sql.includes('AS busy')) return { rows: [{ online: true, busy: false }] };
        return { rows: [] };
    });
    const connect = vi.fn(async () => ({ query, release: vi.fn() }));
    const router = displaysRouter({ connect } as unknown as Pool, (_req, _res, next) => next(), { error: vi.fn() }, authUrl);
    async function call(method: 'get' | 'post' | 'patch' | 'delete', route: string, body?: unknown, expectedId?: string) {
        const layer = router.stack.find(entry => entry.route?.path === route && entry.route.stack.some(handler => handler.method === method));
        const handle = layer?.route?.stack.at(-1)?.handle as RequestHandler;
        const request = {
            body, user, query: { id: expectedId }, params: { id: displayId },
            get: (name: string) => name.toLowerCase() === 'authorization' ? 'Bearer account-credential' : undefined,
        };
        const response = { status: vi.fn().mockReturnThis(), json: vi.fn(), sendStatus: vi.fn() };
        await handle(request as unknown as Request, response as unknown as Response, vi.fn());
        return response;
    }
    return { call, connect, query };
}

afterEach(() => vi.restoreAllMocks());

describe('paired display API', () => {
    it('rejects non-HTTPS media and inverted schedules before accessing persistence', async () => {
        const { call, connect } = harness();
        const item = { id: 'opening', type: 'image', seconds: 10, content: 'http://example.test/banner.png' };
        const insecure = await call('patch', '/:id', { items: [item] });
        expect(insecure.status).toHaveBeenCalledWith(400);

        const inverted = await call('patch', '/:id', {
            items: [{ ...item, content: 'https://example.test/banner.png',
                startsAt: '2027-01-01T09:00:00Z', endsAt: '2027-01-01T08:00:00Z' }],
        });
        expect(inverted.status).toHaveBeenCalledWith(400);
        expect(connect).not.toHaveBeenCalled();
    });

    it('gives the receiver only server-approved ICE configuration', async () => {
        const approved = [{ urls: 'turns:approved.example.test:5349', username: 'test-user', credential: 'test-key' }];
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(globalThis.Response.json({ iceServers: approved }));
        const { call, query } = harness('https://auth.example.test');
        const result = await call('post', '/:id/presentation', { offer, iceServers: [{ urls: 'stun:untrusted.example.test' }] });
        expect(result.status).toHaveBeenCalledWith(201);
        expect(fetchMock).toHaveBeenCalledWith('https://auth.example.test/api/auth/turn-credentials', expect.objectContaining({ redirect: 'error' }));
        expect(query).toHaveBeenCalledWith(expect.stringContaining('ice_servers = $6'), [
            user.tenantId, user.sub, displayId, expect.any(String), JSON.stringify(offer), JSON.stringify(approved),
        ]);
    });

    it('scopes a stop request to the authenticated owner and the expected presentation', async () => {
        const { call, query } = harness();
        const response = await call('delete', '/:id/presentation', undefined, oldSession);
        expect(response.status).toHaveBeenCalledWith(404);
        expect(query).toHaveBeenCalledWith(
            expect.stringContaining('tenant_id = $1 AND owner_id = $2 AND id = $3 AND ($4::uuid IS NULL OR session_id = $4)'),
            [user.tenantId, user.sub, displayId, oldSession],
        );
    });
});
