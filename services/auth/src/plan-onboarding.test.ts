import crypto from 'node:crypto';
import express from 'express';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { billingRouter } from './billing.js';
import { businessWorkspacesRouter } from './business-workspaces.js';
import { enterpriseWorkspacesRouter } from './enterprise-workspaces.js';
import { platformAdminAnalyticsRouter } from './platform-admin-analytics.js';
import { departmentSchema, normalizeOrigin, slugSchema } from './workspace-governance-helpers.js';
import { syncBusinessPlanWorkspace } from './workspace-provisioning.js';
import { getEntitlements } from '../../../shared/entitlements.cjs';

const tenantId = '00000000-0000-4000-8000-000000000101';
const userId = '00000000-0000-4000-8000-000000000202';
const workspaceId = '00000000-0000-4000-8000-000000000303';
const subId = '00000000-0000-4000-8000-000000000404';
const adminId = '00000000-0000-4000-8000-000000000505';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

async function withServer(routerFactory: () => express.Router, fn: (baseUrl: string) => Promise<void>) {
    const app = express();
    app.use((req, _res, next) => {
        if (req.path.startsWith('/webhooks/')) {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(Buffer.from(chunk)));
            req.on('end', () => {
                (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.concat(chunks);
                next();
            });
            return;
        }
        express.json()(req, _res, next);
    });
    app.use(routerFactory());
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
        });
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('Missing port');
        await fn(`http://127.0.0.1:${addr.port}`);
    } finally {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

describe('Plan-linked onboarding architecture & validation hardening', () => {
    it('normalizes slugs, bare hostnames, empty departments, and business_plus entitlements cleanly without 400 traps', () => {
        expect(slugSchema.parse('  Acme Global Corp.  ')).toBe('acme-global-corp');
        expect(normalizeOrigin('sfu.acme.internal')).toBe('https://sfu.acme.internal');
        expect(normalizeOrigin('https://edge.acme.example/metrics?foo=1')).toBe('https://edge.acme.example');
        expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
        expect(departmentSchema.parse('   ')).toBeNull();

        const ent = getEntitlements({ subscription_plan: 'business_plus', role: 'user' });
        expect(ent.plan).toBe('business');
        expect(ent.status).toBe('paid_active');
        expect(ent.features).toContain('cloud_recording');
        expect(ent.features).toContain('meeting_scheduling');
    });

    it('auto-provisions Business workspace during paid Cashfree webhook activation', async () => {
        const cashfreeSecret = 'cf_webhook_biz_secret';
        vi.stubEnv('CASHFREE_CLIENT_ID', 'cf_client');
        vi.stubEnv('CASHFREE_CLIENT_SECRET', cashfreeSecret);
        vi.stubEnv('CASHFREE_WEBHOOK_SECRET', cashfreeSecret);
        vi.stubEnv('CASHFREE_ENVIRONMENT', 'sandbox');

        const queries: Array<{ sql: string; params?: unknown[] }> = [];
        const client = {
            query: vi.fn(async (sql: string, params?: unknown[]) => {
                queries.push({ sql, params });
                if (sql.includes('qsvc_payment_subscription_context')) {
                    return {
                        rows: [{
                            id: subId,
                            tenant_id: tenantId,
                            user_id: userId,
                            plan: 'business',
                            provider_plan_id: 'cf_plan_biz',
                            status: 'pending',
                            current_period_end: null,
                            currency: 'INR',
                            base_amount: '1938',
                            tax_percent: '18',
                            tax_amount: '348.84',
                            total_amount: '2286.84',
                            trial_checkout: false,
                            trial_days: 14,
                            billing_period: 'monthly',
                        }],
                        rowCount: 1,
                    };
                }
                if (sql.includes('INSERT INTO public.payment_webhook_events')) return { rows: [{ id: 1 }], rowCount: 1 };
                if (sql.includes('INSERT INTO public.payment_captures')) return { rows: [{ id: 1 }], rowCount: 1 };
                if (sql.includes('FROM public.users WHERE id = $1 LIMIT 1')) {
                    return { rows: [{ display_name: 'Maya Rao', email: 'maya@company.example' }], rowCount: 1 };
                }
                if (sql.includes('INSERT INTO public.business_workspaces')) {
                    return { rows: [{ id: workspaceId }], rowCount: 1 };
                }
                return { rows: [], rowCount: 1 };
            }),
            release: vi.fn(),
        };

        const realFetch = globalThis.fetch;
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
            return Response.json({
                subscription_id: 'cf_sub_biz_1',
                subscription_status: 'ACTIVE',
                next_schedule_date: new Date(Date.now() + 30 * 86400_000).toISOString(),
                plan_details: {
                    plan_id: 'cf_plan_biz',
                    plan_currency: 'INR',
                    plan_amount: 2286.84,
                    plan_interval_type: 'MONTH',
                    plan_intervals: 1,
                    plan_max_cycles: 100,
                },
                subscription_tags: { qsvc_checkout_id: subId },
            });
        }));

        const pool = { connect: vi.fn(async () => client), query: vi.fn(async () => ({ rows: [] })) } as unknown as Pool;
        await withServer(
            () => billingRouter(pool, async () => ({ sub: userId, tenantId, email: 'maya@company.example', role: 'user' }), { warn: vi.fn(), error: vi.fn() }),
            async baseUrl => {
                const rawBody = Buffer.from(JSON.stringify({
                    type: 'SUBSCRIPTION_PAYMENT_SUCCESS',
                    event_time: new Date().toISOString(),
                    data: {
                        subscription_id: 'cf_sub_biz_1',
                        payment_id: 'pay_biz_1',
                        payment_type: 'CHARGE',
                        payment_status: 'SUCCESS',
                        payment_currency: 'INR',
                        payment_amount: 2286.84,
                    },
                }));
                const ts = String(Date.now());
                const sig = crypto.createHmac('sha256', cashfreeSecret).update(ts).update(rawBody).digest('base64');
                const res = await fetch(`${baseUrl}/webhooks/cashfree`, {
                    method: 'POST',
                    headers: { 'x-webhook-signature': sig, 'x-webhook-timestamp': ts, 'content-type': 'application/json' },
                    body: rawBody,
                });
                expect(res.status).toBe(200);
            },
        );

        const wsInsert = queries.find(q => q.sql.includes('INSERT INTO public.business_workspaces'));
        expect(wsInsert).toBeTruthy();
        expect(wsInsert?.params).toEqual(expect.arrayContaining([tenantId, userId, 'Maya Rao Team', 'business', 25, subId, 'checkout']));
        expect(queries.some(q => q.sql.includes('INSERT INTO public.business_workspace_members'))).toBe(true);
    });

    it('upgrades seat limit without shrinking custom quota in syncBusinessPlanWorkspace', async () => {
        const query = vi.fn(async (sql: string, _params?: unknown[]) => {
            if (sql.includes('FROM public.business_workspaces') && sql.includes('owner_user_id = $1')) {
                return { rows: [{ id: workspaceId, seat_limit: 40, billing_source: 'admin' }] };
            }
            return { rows: [] };
        });
        const synced = await syncBusinessPlanWorkspace({ query } as unknown as Pick<Pool, 'query'>, {
            userId,
            tenantId,
            plan: 'business',
            billingSource: 'checkout',
            paymentSubscriptionId: subId,
        });
        expect(synced).toEqual({ workspaceId, plan: 'business', seatLimit: 40 });
        const updateCall = query.mock.calls.find(([sql]) => sql.includes('UPDATE public.business_workspaces'));
        expect(updateCall?.[1]).toEqual(expect.arrayContaining([workspaceId, userId, 'business', 40, subId, 'checkout']));
    });

    it('supports pending-owner Business Team provisioning when admin email is not yet registered and self-service claim', async () => {
        vi.stubEnv('QSVC_ADMIN_EMAILS', 'super@example.test');
        const query = vi.fn(async (sql: string) => {
            if (sql.includes("FROM public.tenants WHERE slug = 'personal-free'")) {
                return { rows: [{ id: tenantId }] };
            }
            if (sql.includes('INSERT INTO public.business_workspaces')) {
                return { rows: [{ id: workspaceId }] };
            }
            if (sql.includes('FROM public.business_workspaces bw')) {
                return {
                    rows: [{
                        id: workspaceId,
                        tenant_id: tenantId,
                        owner_user_id: null,
                        pending_owner_email: 'newowner@acme.test',
                        owner_email: 'newowner@acme.test',
                        owner_name: 'newowner@acme.test',
                        name: 'newowner Team',
                        plan: 'business',
                        seat_limit: 25,
                        settings: {},
                        is_active: true,
                        billing_source: 'admin',
                        created_at: new Date().toISOString(),
                    }],
                };
            }
            if (sql.includes('INSERT INTO public.business_workspace_invitations')) {
                return { rows: [{ id: '00000000-0000-4000-8000-000000000777', expires_at: new Date(Date.now() + 86400_000).toISOString() }] };
            }
            if (sql.includes('qsvc_claim_business_invitation')) {
                return {
                    rows: [{
                        status: 'claimed',
                        workspace_id: workspaceId,
                        tenant_id: tenantId,
                        workspace_name: 'newowner Team',
                        plan: 'business',
                        role: 'owner',
                    }],
                };
            }
            return { rows: [] };
        });
        const pool = { connect: vi.fn(async () => ({ query, release: vi.fn() })), query } as unknown as Pool;

        await withServer(
            () => businessWorkspacesRouter(pool, async token => ({
                sub: token === 'admin' ? adminId : userId,
                tenantId,
                email: token === 'admin' ? 'super@example.test' : 'newowner@acme.test',
            }), { error: vi.fn() }),
            async baseUrl => {
                const createRes = await fetch(`${baseUrl}/admin/teams`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ownerEmail: 'newowner@acme.test', name: '', plan: 'business', seatLimit: '' }),
                });
                expect(createRes.status).toBe(201);
                const createJson = await createRes.json() as { ownerPending: boolean; ownerInvitation: { joinUrl: string; role: string } };
                expect(createJson.ownerPending).toBe(true);
                expect(createJson.ownerInvitation.role).toBe('owner');
                expect(createJson.ownerInvitation.joinUrl).toContain('/business/accept?token=');

                const claimRes = await fetch(`${baseUrl}/claim`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                });
                expect(claimRes.status).toBe(200);
                const claimJson = await claimRes.json() as { ok: boolean; role: string; workspaceId: string };
                expect(claimJson).toMatchObject({ ok: true, role: 'owner', workspaceId });
            },
        );
    });

    it('auto-slugifies Enterprise creation, detects pending Enterprise invites cleanly, and rotates JWT on accept', async () => {
        vi.stubEnv('QSVC_ADMIN_EMAILS', 'super@example.test');
        const query = vi.fn(async (sql: string) => {
            if (sql.includes('INSERT INTO public.tenants')) return { rows: [{ id: tenantId }] };
            if (sql.includes('INSERT INTO public.enterprise_workspace_invitations')) {
                return { rows: [{ id: '00000000-0000-4000-8000-000000000888', expires_at: new Date(Date.now() + 86400_000).toISOString() }] };
            }
            if (sql.includes('qsvc_pending_workspace_invitations_for_email')) {
                return {
                    rows: [{
                        kind: 'enterprise',
                        invitation_id: '00000000-0000-4000-8000-000000000888',
                        tenant_id: tenantId,
                        workspace_id: null,
                        workspace_name: 'Acme Defense',
                        tenant_slug: 'acme-defense',
                        plan: 'enterprise',
                        role: 'owner',
                        department: null,
                        deployment_mode: 'hybrid',
                        expires_at: new Date(Date.now() + 86400_000).toISOString(),
                    }],
                };
            }
            if (sql.includes('qsvc_claim_enterprise_invitation')) {
                return {
                    rows: [{
                        status: 'claimed',
                        tenant_id: tenantId,
                        tenant_slug: 'acme-defense',
                        workspace_name: 'Acme Defense',
                        role: 'owner',
                        deployment_mode: 'hybrid',
                    }],
                };
            }
            return { rows: [] };
        });
        const pool = { connect: vi.fn(async () => ({ query, release: vi.fn() })), query } as unknown as Pool;
        const issueSession = vi.fn(async () => 'rotated-enterprise-jwt-token');

        await withServer(
            () => enterpriseWorkspacesRouter(
                pool,
                async token => ({
                    sub: token === 'admin' ? adminId : userId,
                    tenantId: '00000000-0000-4000-8000-000000000999',
                    email: token === 'admin' ? 'super@example.test' : 'ceo@acme-defense.test',
                }),
                { error: vi.fn() },
                { issueSession },
            ),
            async baseUrl => {
                // Omitted slug + bare hybrid origin + numeric strings must succeed with 201 instead of 400
                const createRes = await fetch(`${baseUrl}/tenants`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        name: 'Acme Defense',
                        ownerEmail: 'ceo@acme-defense.test',
                        deploymentMode: 'hybrid',
                        counterpartOrigin: 'edge.acme-defense.internal',
                        seatLimit: '400',
                        licenseDays: '',
                    }),
                });
                expect(createRes.status).toBe(201);
                const createJson = await createRes.json() as { tenant: { slug: string; counterpartOrigin: string; seatLimit: number } };
                expect(createJson.tenant).toMatchObject({
                    slug: 'acme-defense',
                    counterpartOrigin: 'https://edge.acme-defense.internal',
                    seatLimit: 400,
                });

                // Signed-in user visiting /enterprise before claiming gets 200 onboarding cue instead of 403
                const preRes = await fetch(`${baseUrl}/`, { headers: { Authorization: 'Bearer owner' } });
                expect(preRes.status).toBe(200);
                const preJson = await preRes.json() as { onboarding: string; pendingInvitation: { workspaceName: string } };
                expect(preJson.onboarding).toBe('pending_invitation');
                expect(preJson.pendingInvitation.workspaceName).toBe('Acme Defense');

                // Claiming returns rotated session token reflecting new enterprise tenant_id
                const claimRes = await fetch(`${baseUrl}/claim`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                });
                expect(claimRes.status).toBe(200);
                const claimJson = await claimRes.json() as { sessionToken: string; tenantId: string };
                expect(claimJson.sessionToken).toBe('rotated-enterprise-jwt-token');
                expect(claimJson.tenantId).toBe(tenantId);
                expect(issueSession).toHaveBeenCalledWith(userId);
            },
        );
    });

    it('lets Platform Super Admin assign plan and link Business/Enterprise workspace cleanly', async () => {
        vi.stubEnv('QSVC_ADMIN_EMAILS', 'super@example.test');
        const query = vi.fn(async (sql: string) => {
            if (sql.includes('qsvc_admin_assign_user_plan')) {
                return { rows: [{ result: { ok: true, userId, email: 'buyer@example.test', plan: 'business', workspaceId } }] };
            }
            return { rows: [] };
        });

        await withServer(
            () => platformAdminAnalyticsRouter(
                async () => ({ sub: adminId, email: 'super@example.test', tenantId }),
                { query } as unknown as Pick<Pool, 'query'>,
            ),
            async baseUrl => {
                const res = await fetch(`${baseUrl}/users/${userId}/plan`, {
                    method: 'PATCH',
                    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ plan: 'business', seatLimit: '30', teamName: 'Revenue Ops' }),
                });
                expect(res.status).toBe(200);
                expect(await res.json()).toMatchObject({ ok: true, plan: 'business', workspaceId });
                expect(query).toHaveBeenCalledWith(
                    'SELECT public.qsvc_admin_assign_user_plan($1, $2, $3, $4, $5, $6, $7) AS result',
                    [adminId, userId, 'business', 30, 'Revenue Ops', null, 365],
                );
            },
        );
    });

    it('provides privacy-safe Business & Enterprise invitation previews, supports resend, and rotates session on Business /accept', async () => {
        const invId = '00000000-0000-4000-8000-000000000612';
        const rawProofToken = 'a'.repeat(43);
        const query = vi.fn(async (sql: string, params?: unknown[]) => {
            if (sql.includes('qsvc_preview_workspace_invitation')) {
                const kind = params?.[0];
                const viewerEmail = params?.[2] as string | null;
                if (kind === 'business') {
                    return {
                        rows: [{
                            status: 'valid',
                            kind: 'business',
                            workspace_name: 'Growth Biz',
                            tenant_slug: 'personal-free',
                            plan: 'business',
                            role: 'member',
                            department: 'Sales',
                            deployment_mode: 'cloud',
                            masked_email: 'te***@company.test',
                            matches_viewer: viewerEmail ? viewerEmail === 'teammate@company.test' : null,
                            sso_required: false,
                            account_exists: false,
                            expires_at: new Date(Date.now() + 86400_000).toISOString(),
                        }],
                    };
                }
                return {
                    rows: [{
                        status: 'valid',
                        kind: 'enterprise',
                        workspace_name: 'Acme Defense',
                        tenant_slug: 'acme-defense',
                        plan: 'enterprise',
                        role: 'admin',
                        department: 'Security',
                        deployment_mode: 'hybrid',
                        masked_email: 'al***@acme-defense.test',
                        matches_viewer: viewerEmail ? viewerEmail === 'alice@acme-defense.test' : null,
                        sso_required: true,
                        account_exists: true,
                        expires_at: new Date(Date.now() + 86400_000).toISOString(),
                    }],
                };
            }
            if (sql.includes('FROM public.business_workspace_members bm') && sql.includes('WHERE bm.user_id = $1')) {
                return { rows: [{ workspace_id: workspaceId, role: 'owner' }] };
            }
            if (sql.includes('FROM public.business_workspace_invitations') && sql.includes('FOR UPDATE')) {
                return { rows: [{ id: invId, email: 'teammate@company.test', role: 'member', department: 'Sales', expires_at: new Date(Date.now() + 3600_000).toISOString() }] };
            }
            if (sql.includes('UPDATE public.business_workspace_invitations') && sql.includes('SET token_hash = $3')) {
                return { rows: [{ id: invId, email: 'teammate@company.test', role: 'member', department: 'Sales', expires_at: new Date(Date.now() + 7 * 86400_000).toISOString() }] };
            }
            if (sql.includes('SELECT bw.id, bw.tenant_id')) {
                return {
                    rows: [{
                        id: workspaceId, tenant_id: tenantId, owner_user_id: userId,
                        name: 'Growth Biz', plan: 'business', seat_limit: 25,
                        settings: {}, is_active: true, created_at: new Date().toISOString(),
                        owner_email: 'owner@company.test', owner_name: 'Owner',
                    }],
                };
            }
            if (sql.includes('qsvc_claim_business_invitation')) {
                return {
                    rows: [{
                        status: 'claimed',
                        workspace_id: workspaceId,
                        tenant_id: tenantId,
                        workspace_name: 'Growth Biz',
                        plan: 'business',
                        role: 'member',
                    }],
                };
            }
            return { rows: [] };
        });
        const pool = { connect: vi.fn(async () => ({ query, release: vi.fn() })), query } as unknown as Pool;
        const issueSession = vi.fn(async () => 'rotated-business-jwt');

        await withServer(
            () => {
                const root = express.Router();
                root.use('/biz', businessWorkspacesRouter(pool, async token => ({
                    sub: userId,
                    tenantId,
                    email: token === 'wrong' ? 'other@company.test' : 'teammate@company.test',
                }), { error: vi.fn() }, { issueSession }));
                root.use('/ent', enterpriseWorkspacesRouter(pool, async () => ({
                    sub: userId,
                    tenantId,
                    email: 'alice@acme-defense.test',
                }), { error: vi.fn() }, { issueSession }));
                return root;
            },
            async baseUrl => {
                const anonPreview = await fetch(`${baseUrl}/biz/invitation-preview?token=${rawProofToken}`);
                expect(anonPreview.status).toBe(200);
                const anonJson = await anonPreview.json() as { maskedEmail: string; matchesViewer: boolean | null; accountExists: boolean };
                expect(anonJson.maskedEmail).toBe('te***@company.test');
                expect(anonJson.matchesViewer).toBeNull();
                expect(anonJson.accountExists).toBe(false);

                const wrongViewerPreview = await fetch(`${baseUrl}/biz/invitation-preview?token=${rawProofToken}`, {
                    headers: { Authorization: 'Bearer wrong' },
                });
                expect((await wrongViewerPreview.json() as { matchesViewer: boolean }).matchesViewer).toBe(false);

                const entPreview = await fetch(`${baseUrl}/ent/invitation-preview?token=${rawProofToken}`, {
                    headers: { Authorization: 'Bearer ok' },
                });
                const entJson = await entPreview.json() as { ssoRequired: boolean; matchesViewer: boolean; deploymentMode: string };
                expect(entJson).toMatchObject({ ssoRequired: true, matchesViewer: true, deploymentMode: 'hybrid' });

                const resendRes = await fetch(`${baseUrl}/biz/invitations/${invId}/resend`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                });
                expect(resendRes.status).toBe(200);
                const resendJson = await resendRes.json() as { invitation: { joinUrl: string; email: string } };
                expect(resendJson.invitation.email).toBe('teammate@company.test');
                expect(resendJson.invitation.joinUrl).toContain('/business/accept?token=');

                const acceptRes = await fetch(`${baseUrl}/biz/accept`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer match', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token: rawProofToken }),
                });
                expect(acceptRes.status).toBe(200);
                const acceptJson = await acceptRes.json() as { sessionToken: string; workspaceId: string };
                expect(acceptJson).toMatchObject({ sessionToken: 'rotated-business-jwt', workspaceId });
                expect(issueSession).toHaveBeenCalledWith(userId);
            },
        );
    });

    it('supports Enterprise direct member addition/re-activation, resend, and re-inviting removed members cleanly', async () => {
        const invId = '00000000-0000-4000-8000-000000000778';
        let sameTenantMode: 'removed' | 'missing' = 'removed';
        const query = vi.fn(async (sql: string, params?: unknown[]) => {
            if (sql.includes('u.enterprise_workspace_role AS role')) return { rows: [{ role: 'owner' }] };
            if (sql.includes('SELECT seat_limit FROM public.enterprise_workspaces')) return { rows: [{ seat_limit: 50 }] };
            if (sql.includes('count(*)::text AS count') && sql.includes('public.users')) return { rows: [{ count: '3' }] };
            if (sql.includes('count(*)::text AS count') && sql.includes('enterprise_workspace_invitations')) return { rows: [{ count: '1' }] };
            if (sql.includes('FROM public.users') && sql.includes('FOR UPDATE')) {
                if (sameTenantMode === 'removed') {
                    return {
                        rows: [{
                            id: '00000000-0000-4000-8000-000000000901',
                            email: 'rejoined@acme.test',
                            is_active: true,
                            enterprise_workspace_role: null,
                        }],
                    };
                }
                return { rows: [] };
            }
            if (sql.includes('AND enterprise_workspace_role IS NOT NULL') && sql.includes('lower(email) = $2')) {
                return { rows: [] };
            }
            if (sql.includes('FROM public.enterprise_workspace_invitations') && sql.includes('FOR UPDATE')) {
                return { rows: [{ id: invId, email: 'external@partner.test', role: 'manager', department: 'Ops', expires_at: new Date(Date.now() + 86400_000).toISOString() }] };
            }
            if (sql.includes('INSERT INTO public.enterprise_workspace_invitations')) {
                return { rows: [{ id: invId, expires_at: new Date(Date.now() + 7 * 86400_000).toISOString() }] };
            }
            if (sql.includes('UPDATE public.enterprise_workspace_invitations') && sql.includes('SET token_hash = $3')) {
                return { rows: [{ id: invId, email: 'external@partner.test', role: 'manager', department: 'Ops', expires_at: new Date(Date.now() + 7 * 86400_000).toISOString() }] };
            }
            if (sql.includes('SELECT t.id, t.slug, t.name')) {
                return {
                    rows: [{
                        id: tenantId, slug: 'acme', name: 'Acme Corp', is_active: true,
                        deployment_mode: 'cloud', plan: 'enterprise', seat_limit: 50,
                        data_residency_region: 'in-mum', counterpart_origin: null,
                        license_expires_at: null, agent_version: null, last_heartbeat_at: null,
                        feature_flags: {}, policies: {}, has_pairing_token: false, pairing_token_expires_at: null,
                    }],
                };
            }
            if (sql.includes('SELECT id, email, display_name')) return { rows: [] };
            return { rows: [] };
        });
        const pool = { connect: vi.fn(async () => ({ query, release: vi.fn() })), query } as unknown as Pool;

        await withServer(
            () => enterpriseWorkspacesRouter(pool, async () => ({ sub: userId, tenantId, email: 'owner@acme.test' }), { error: vi.fn() }),
            async baseUrl => {
                // Direct add activates removed/same-tenant user immediately without needing an email claim step
                const directRes = await fetch(`${baseUrl}/members`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email: 'rejoined@acme.test', role: 'manager', department: 'Ops' }),
                });
                expect(directRes.status).toBe(200);
                const directJson = await directRes.json() as { mode: string; member: { email: string; role: string } };
                expect(directJson).toMatchObject({ mode: 'added', member: { email: 'rejoined@acme.test', role: 'manager' } });
                expect(query).toHaveBeenCalledWith(
                    expect.stringContaining('enterprise_workspace_role = $3'),
                    ['00000000-0000-4000-8000-000000000901', tenantId, 'manager', 'Ops'],
                );

                // Unregistered user via POST /members smoothly creates an invitation + joinUrl
                sameTenantMode = 'missing';
                const inviteRes = await fetch(`${baseUrl}/members`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email: 'external@partner.test', role: 'manager', department: 'Ops' }),
                });
                expect(inviteRes.status).toBe(201);
                const inviteJson = await inviteRes.json() as { mode: string; invitation: { joinUrl: string; email: string } };
                expect(inviteJson.mode).toBe('invited');
                expect(inviteJson.invitation.joinUrl).toContain('/enterprise/accept?token=');

                // Removed member check no longer blocks POST /invitations
                const reinviteRes = await fetch(`${baseUrl}/invitations`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email: 'rejoined@acme.test', role: 'member' }),
                });
                expect(reinviteRes.status).toBe(200);
                expect((await reinviteRes.json() as { invitation: { email: string } }).invitation.email).toBe('rejoined@acme.test');

                // Resend rotates proof token and returns fresh joinUrl
                const resendRes = await fetch(`${baseUrl}/invitations/${invId}/resend`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                });
                expect(resendRes.status).toBe(200);
                const resendJson = await resendRes.json() as { invitation: { joinUrl: string; email: string } };
                expect(resendJson.invitation.email).toBe('external@partner.test');
                expect(resendJson.invitation.joinUrl).toContain('/enterprise/accept?token=');
            },
        );
    });
});
