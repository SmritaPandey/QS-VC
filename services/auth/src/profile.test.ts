import { afterEach, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { profileHandler } from './profile.js';
import { InvalidSessionError } from './sessions.js';
afterEach(() => vi.unstubAllEnvs());

function response() {
    const res = { status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    return res;
}
it('keeps infrastructure failures distinct from invalid credentials in the profile route', async () => {
    const verify = vi.fn().mockResolvedValue({ sub: 'user' });
    const query = vi.fn().mockRejectedValue(new Error('database unavailable'));
    const req = { headers: { authorization: 'Bearer valid' } } as Request;
    const res = response();
    await profileHandler(verify, { query })(req, res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(503);
    verify.mockRejectedValue(new InvalidSessionError('revoked'));
    const invalid = response();
    await profileHandler(verify, { query })(req, invalid as unknown as Response);
    expect(invalid.status).toHaveBeenCalledWith(401);
});
it('returns the existing profile contract without exposing the session identifier', async () => {
    const res = response();
    await profileHandler(async () => ({ sub: 'user' }), { query: vi.fn().mockResolvedValue({ rows: [{ id: 'user', preferences: { _authSessionId: 'secret', language: 'ja' } }] }) })({ headers: { authorization: 'Bearer valid' } } as Request, res as unknown as Response);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 'user', preferences: { language: 'ja' } }));
});

it('applies the platform admin allow-list to an already-signed-in profile', async () => {
    const res = response();
    await profileHandler(async () => ({ sub: 'user' }), { query: vi.fn().mockResolvedValue({ rows: [{
        id: 'user', email: 'contact@neurqai.com', role: 'member', preferences: {},
    }] }) })({ headers: { authorization: 'Bearer valid' } } as Request, res as unknown as Response);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ role: 'admin', isPlatformAdmin: true }));
});

it.each([
    ['cloud', 'services@madylabs.xyz', 'member', true],
    ['cloud', 'customer@example.test', 'admin', false],
    ['onprem', 'services@madylabs.xyz', 'admin', false],
    ['onprem', 'approved@internal.test', 'member', true],
    ['onprem', 'other@internal.test', 'member', false],
])('reports approved admin access for %s / %s from server configuration', async (deployment, email, role, allowed) => {
    vi.stubEnv('QSVC_DEPLOYMENT', deployment);
    vi.stubEnv('QSVC_ADMIN_EMAILS', 'approved@internal.test');
    const res = response();
    await profileHandler(async () => ({ sub: 'user' }), { query: vi.fn().mockResolvedValue({ rows: [{ id: 'user', email, role }] }) })(
        { headers: { authorization: 'Bearer valid' } } as Request, res as unknown as Response);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ isPlatformAdmin: allowed }));
});

it('strips all internal _auth* preference keys including _authSessionIds from the profile response', async () => {
    const res = response();
    await profileHandler(async () => ({ sub: 'user' }), {
        query: vi.fn().mockResolvedValue({
            rows: [{
                id: 'user',
                preferences: {
                    _authSessionId: 'secret-1',
                    _authSessionIds: ['secret-1', 'secret-2'],
                    _authCustom: 'internal',
                    language: 'hi',
                },
            }],
        }),
    })({ headers: { authorization: 'Bearer valid' } } as Request, res as unknown as Response);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 'user', preferences: { language: 'hi' } }));
});
