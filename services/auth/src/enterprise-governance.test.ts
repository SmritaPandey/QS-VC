import express from 'express';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { enterpriseWorkspacesRouter } from './enterprise-workspaces.js';
import { enterpriseAnalytics } from './enterprise-analytics.js';
import { parseCsvOrRows, buildSignedOfflineLicense } from './workspace-governance-helpers.js';

const tenantId = '00000000-0000-4000-8000-000000000099';
const actorId = '00000000-0000-4000-8000-000000000091';

it('parses bulk CSV member lists cleanly and rejects malformed or duplicate emails', () => {
    const result = parseCsvOrRows({
        csv: [
            'email,role,department',
            'Alice@Acme.com,admin,Security',
            'bob@acme.com,manager,Engineering',
            'alice@acme.com,member,Sales',
            'not-an-email,member,Ops',
        ].join('\n'),
    });
    expect(result.valid).toEqual([
        { email: 'alice@acme.com', role: 'admin', department: 'Security' },
        { email: 'bob@acme.com', role: 'manager', department: 'Engineering' },
    ]);
    expect(result.rejected).toHaveLength(2);
});

it('signs an offline intranet license bundle deterministically', () => {
    const bundle = buildSignedOfflineLicense({
        tenantId,
        slug: 'defense-net',
        name: 'Defense Net',
        plan: 'enterprise',
        seatLimit: 500,
        deploymentMode: 'intranet',
        dataResidencyRegion: 'local-onprem',
        featureFlags: { recording: true, aiNotes: false },
        expiresAt: '2027-12-01T00:00:00.000Z',
        issuedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(bundle.signedBundle.format).toBe('qsvc-intranet-license-v1');
    expect(bundle.signature).toMatch(/^[a-f0-9]{64}$/);
});

it('allows Platform Super Admin to list tenants and issue Mode B hybrid pairing tokens', async () => {
    const query = vi.fn(async (sql: string) => {
        if (sql.includes('qsvc_platform_list_enterprises')) {
            return {
                rows: [{
                    tenant_id: tenantId, slug: 'acme-hybrid', name: 'Acme Hybrid', is_active: true,
                    deployment_mode: 'hybrid', plan: 'enterprise', seat_limit: 120,
                    data_residency_region: 'in-mum', counterpart_origin: 'https://sfu.acme.internal',
                    license_expires_at: null, agent_version: '2.1.0', last_heartbeat_at: null,
                    feature_flags: { recording: true }, policies: {}, active_members: '18',
                    total_members: '20', admin_count: '2', created_at: '2026-12-01T00:00:00Z',
                }],
            };
        }
        if (sql.includes('FROM public.tenants WHERE slug = $1')) {
            return { rows: [{ id: tenantId, name: 'Acme Hybrid' }] };
        }
        if (sql.includes('SELECT deployment_mode FROM public.enterprise_workspaces')) {
            return { rows: [{ deployment_mode: 'hybrid' }] };
        }
        return { rows: [] };
    });
    const pool = { connect: async () => ({ query, release: vi.fn() }), query } as unknown as Pool;

    const app = express();
    app.use(express.json());
    app.use('/ew', enterpriseWorkspacesRouter(pool, async () => ({
        sub: actorId,
        tenantId,
        email: 'services@madylabs.xyz',
        role: 'admin',
    }), { error: vi.fn() }));
    app.use('/ea', enterpriseAnalytics(async () => ({
        sub: actorId,
        tenantId,
        email: 'services@madylabs.xyz',
        role: 'admin',
    }), pool));

    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise<void>(resolve => server.once('listening', resolve));
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('Missing server address');
        const base = `http://127.0.0.1:${addr.port}`;

        const listRes = await fetch(`${base}/ew/tenants`, { headers: { Authorization: 'Bearer admin' } });
        expect(listRes.status).toBe(200);
        const listJson = await listRes.json() as { tenants: Array<Record<string, unknown>> };
        expect(listJson.tenants[0]).toMatchObject({
            slug: 'acme-hybrid',
            deploymentMode: 'hybrid',
            seatLimit: 120,
            activeMembers: 18,
            adminCount: 2,
        });

        const tokenRes = await fetch(`${base}/ew/tenants/acme-hybrid/pairing-token`, {
            method: 'POST',
            headers: { Authorization: 'Bearer admin' },
        });
        expect(tokenRes.status).toBe(201);
        const tokenJson = await tokenRes.json() as { pairingToken?: string; expiresAt?: string };
        expect(tokenJson.pairingToken).toBeTruthy();
        expect(tokenJson.expiresAt).toBeTruthy();

        const summaryRes = await fetch(`${base}/ea/summary?days=30&slug=acme-hybrid`, {
            headers: { Authorization: 'Bearer admin' },
        });
        expect(summaryRes.status).toBe(200);
        const summaryJson = await summaryRes.json() as { peakHours: unknown[] };
        expect(summaryJson.peakHours).toHaveLength(24);
    } finally {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
