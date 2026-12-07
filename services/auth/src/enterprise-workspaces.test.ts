import type { Request, Response } from 'express';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { enterpriseWorkspacesRouter } from './enterprise-workspaces.js';

const actorId = '00000000-0000-4000-8000-000000000011';
const tenantId = '00000000-0000-4000-8000-000000000012';
const targetId = '00000000-0000-4000-8000-000000000013';

function harness(role: 'owner' | 'manager' | 'member', targetExists = false) {
    const query = vi.fn(async (sql: string, _parameters?: unknown[]) => {
        if (sql.includes('u.enterprise_workspace_role AS role')) return { rows: [{ role }] };
        if (targetExists && sql.includes('DELETE FROM public.enterprise_workspace_invitations')) {
            return { rows: [{ email: 'invitee@example.test' }] };
        }
        if (targetExists && sql.includes('SELECT email, is_active')) {
            return { rows: [{ email: 'member@example.test', is_active: true }] };
        }
        return { rows: [] };
    });
    const connect = vi.fn(async () => ({ query, release: vi.fn() }));
    const db = { connect } as unknown as Pool;
    const router = enterpriseWorkspacesRouter(
        db, async () => ({ sub: actorId, tenantId, role: 'admin', email: 'owner@example.test' }), { error: vi.fn() },
    );
    async function run(path: string, body: unknown) {
        const req = { get: () => 'Bearer checked-session', body, params: { id: targetId } };
        const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
        const layer = router.stack.find(item => item.route?.path === path);
        if (!layer?.route) throw new Error(`Missing enterprise route ${path}`);
        await layer.route.stack[0].handle(req as unknown as Request, response as unknown as Response, vi.fn());
        return response;
    }
    return { run, connect, query };
}

it('keeps legacy admin role from creating enterprises or managing people', async () => {
    const { run, connect, query } = harness('member');
    expect((await run('/tenants', {})).status).toHaveBeenCalledWith(403);
    expect(connect).not.toHaveBeenCalled();
    expect((await run('/members/:id', { active: false })).status).toHaveBeenCalledWith(403);
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE users'))).toBe(false);
    expect(query).toHaveBeenCalledWith('ROLLBACK');
});

it('scopes member lookup to the verified tenant and leaves a missing member untouched', async () => {
    const { run, query } = harness('owner');
    const response = await run('/members/:id', { active: false, tenantId: targetId });
    expect(response.status).toHaveBeenCalledWith(404);
    expect(query).toHaveBeenCalledWith(expect.stringMatching(/tenant_id = \$2.*enterprise_workspace_role = 'member'/), [targetId, tenantId]);
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE users'))).toBe(false);
});

it('clears both session stores and commits an audit row when deactivating a member', async () => {
    const { run, query } = harness('owner', true);
    expect((await run('/members/:id', { active: false })).json).toHaveBeenCalledWith({ ok: true });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("preferences - '_authSessionId' - '_authSessionIds'"),
        [targetId, tenantId, false]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO enterprise_workspace_audit'),
        [tenantId, actorId, 'member_deactivated', 'member@example.test']);
    expect(query.mock.calls.at(-1)).toEqual(['COMMIT']);
});

it('deletes pending member invitations within the manager’s tenant and audits the removal', async () => {
    const { run, query } = harness('manager', true);
    expect((await run('/invitations/:id', {})).json).toHaveBeenCalledWith({ ok: true });
    expect(query).toHaveBeenCalledWith(
        expect.stringMatching(/tenant_id = \$2 AND accepted_at IS NULL AND role = ANY/),
        [targetId, tenantId, ['member']],
    );
    expect(query.mock.calls.some(([, params]) => params?.includes('invitation_revoked'))).toBe(true);
    expect(query).toHaveBeenCalledWith('COMMIT');
});

it('rejects invitation removal by members and returns 404 for a missing or protected invitation', async () => {
    const member = harness('member');
    expect((await member.run('/invitations/:id', {})).status).toHaveBeenCalledWith(403);
    expect(member.query.mock.calls.some(([sql]) => sql.includes('DELETE'))).toBe(false);

    const manager = harness('manager');
    expect((await manager.run('/invitations/:id', {})).status).toHaveBeenCalledWith(404);
    expect(manager.query).toHaveBeenCalledWith('ROLLBACK');
});

it('removes an enterprise workspace member from DB while protecting owners and self', async () => {
    const query = vi.fn(async (sql: string) => {
        if (sql.includes('u.enterprise_workspace_role AS role')) return { rows: [{ role: 'owner' }] };
        if (sql.includes('SELECT email, enterprise_workspace_role')) {
            return { rows: [{ email: 'member@example.test', enterprise_workspace_role: 'member' }] };
        }
        return { rows: [] };
    });
    const connect = vi.fn(async () => ({ query, release: vi.fn() }));
    const router = enterpriseWorkspacesRouter(
        { connect } as unknown as Pool,
        async () => ({ sub: actorId, tenantId, role: 'admin', email: 'owner@example.test' }),
        { error: vi.fn() },
    );
    const deleteLayer = router.stack.find(item => item.route?.path === '/members/:id' && (item.route as any).methods?.delete);
    if (!deleteLayer?.route) throw new Error('Missing DELETE /members/:id');

    const resSelf = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await deleteLayer.route.stack[0].handle({ get: () => 'Bearer s', body: {}, params: { id: actorId } } as unknown as Request, resSelf as unknown as Response, vi.fn());
    expect(resSelf.status).toHaveBeenCalledWith(409);

    const resOk = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await deleteLayer.route.stack[0].handle({ get: () => 'Bearer s', body: {}, params: { id: targetId } } as unknown as Request, resOk as unknown as Response, vi.fn());
    expect(resOk.json).toHaveBeenCalledWith({ ok: true });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('enterprise_workspace_role = NULL'), [targetId, tenantId]);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('enterprise_workspace_audit'),
      expect.arrayContaining([tenantId, actorId, targetId, 'member@example.test', 'member_removed']),
    );
});
