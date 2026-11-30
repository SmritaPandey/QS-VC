import { generateKeyPairSync } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exchangeBrokerCode } from './sso-keycloak.js';
import { brokerAlias, passwordBlocked, trustedClaims, type Connection } from './sso-store.js';
import { loopback } from './sso-browser.js';
import { ssoRouter } from './sso.js';

const connection: Connection = {
    id: 'e0239b0f-a9de-4b91-af9c-d791e53c7f88', tenant_id: '01a66bb4-bc01-4f21-abec-3beaa5a60bd8',
    provider: 'oidc', domain: 'tenant.example', dns_token: 'test', verified_at: new Date(), tested_at: new Date(), enforce_sso: true,
};
const claims = { sub: 'broker-subject', email: 'member@tenant.example', email_verified: true, qsvc_idp: brokerAlias(connection.id) };
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('enterprise identity boundary', () => {
    it('requires a verified connection and the exact verified email domain and alias', () => {
        expect(trustedClaims(connection, claims).subject).toBe('broker-subject');
        expect(() => trustedClaims({ ...connection, verified_at: null }, claims)).toThrow();
        expect(() => trustedClaims(connection, { ...claims, email: 'member@sub.tenant.example' })).toThrow();
        expect(() => trustedClaims(connection, { ...claims, qsvc_idp: 'other-provider' })).toThrow();
        expect(() => trustedClaims(connection, { ...claims, email_verified: false })).toThrow();
        expect(() => trustedClaims(connection, claims, 'different@tenant.example')).toThrow();
    });

    it('blocks password login for a verified enforced domain, except platform administrators', async () => {
        vi.stubEnv('QSVC_DEPLOYMENT', 'onprem');
        vi.stubEnv('QSVC_ADMIN_EMAILS', 'admin@tenant.example');
        const query = vi.fn(async (sql: string, params?: string[]) =>
            ({ rows: sql.includes('FROM sso_connections') && params?.[0] === connection.domain ? [connection] : [] }));
        const pool = { connect: async () => ({ query, release() {} }) } as unknown as Pool;
        await expect(passwordBlocked(pool, 'member@TENANT.EXAMPLE')).resolves.toBe(true);
        await expect(passwordBlocked(pool, 'member@unverified.example')).resolves.toBe(false);
        const before = query.mock.calls.length;
        await expect(passwordBlocked(pool, 'admin@tenant.example')).resolves.toBe(false);
        expect(query.mock.calls).toHaveLength(before);
    });

    it('only constructs numeric loopback callbacks on a fixed host', () => {
        const proof = 'a'.repeat(43);
        expect(loopback(51733, proof).href).toBe(`http://127.0.0.1:51733/sso/${proof}`);
        expect(() => loopback('443@other.example', proof)).toThrow();
        expect(() => loopback(22, proof)).toThrow();
        expect(() => loopback(51733, '//other.example')).toThrow();
    });

    it('starts without email only for the configured on-prem verified organisation', async () => {
        vi.stubEnv('QSVC_DEPLOYMENT', 'onprem');
        vi.stubEnv('QSVC_SSO_ENABLED', 'true');
        vi.stubEnv('QSVC_SSO_DEFAULT_DOMAIN', ' TENANT.EXAMPLE ');
        vi.stubEnv('QSVC_SSO_AUTH_URL', 'https://meet.tenant.example');
        let launch: unknown;
        const query = vi.fn(async (sql: string, params?: unknown[]) =>
            ({ rows: sql.includes('FROM sso_connections') && params?.[0] === connection.domain ? [connection]
                : sql.includes('RETURNING payload') && launch ? [{ payload: launch }] : [] }));
        const pool = { connect: async () => ({ query, release() {} }) } as unknown as Pool;
        const app = express().use(express.json(), ssoRouter(pool, async () => ({}), async () => ({}), () => {}));
        const server = app.listen(0, '127.0.0.1');
        try {
            await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
            const addr = server.address();
            if (!addr || typeof addr === 'string') throw Error('Missing server address');
            const post = (path: string, body: object) => fetch(`http://127.0.0.1:${addr.port}/${path}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            const challenge = 'a'.repeat(43);
            await expect((await post('discover', {})).json()).resolves.toEqual({ available: true, required: true });
            const valid = await post('start', { challenge });
            expect(valid.status).toBe(200);
            const { url } = await valid.json() as { url: string };
            const saved = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO sso_challenges'))?.[1]?.[2];
            expect(saved).toMatchObject({ domain: connection.domain, challenge, connectionId: connection.id });
            expect(saved).not.toHaveProperty('email');
            expect((await post('start', { challenge, email: '' })).status).toBe(400);
            expect((await post('start', { challenge, domain: 'other.example' })).status).toBe(400);
            vi.stubEnv('QSVC_SSO_DEFAULT_DOMAIN', 'unverified.example');
            launch = saved;
            expect((await fetch(`http://127.0.0.1:${addr.port}/start${new URL(url).search}`)).status).toBe(403);
            expect((await post('start', { challenge })).status).toBe(404);
            vi.stubEnv('QSVC_SSO_DEFAULT_DOMAIN', 'tenant.example');
            vi.stubEnv('QSVC_DEPLOYMENT', 'hosted');
            await expect((await post('discover', {})).json()).resolves.toEqual({ available: false, required: false });
            expect((await post('start', { challenge })).status).toBe(404);
            expect((await post('start', { challenge, email: claims.email })).status).toBe(200);
        } finally {
            server.close();
        }
    });
});

describe('signed Keycloak callback', () => {
    const broker = 'https://login.tenant.example/realms/qsvc';
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const callback = new URL('https://qsvc.tenant.example/api/auth/sso/callback?code=single-use&state=expected-state');
    const verifier = 'a'.repeat(43);
    function fakeBroker(nonce = 'expected-nonce', expiresIn = 60) {
        vi.stubEnv('QSVC_KEYCLOAK_ISSUER', broker);
        vi.stubEnv('QSVC_KEYCLOAK_INTERNAL_URL', '');
        vi.stubEnv('QSVC_KEYCLOAK_CLIENT_SECRET', 'test-secret');
        vi.stubEnv('QSVC_KEYCLOAK_CLIENT_ID', 'qsvc');
        let redeemed = false;
        const tokenRequest = vi.fn();
        vi.stubGlobal('fetch', async (input: URL | string, options?: RequestInit) => {
            const url = String(input);
            if (url.endsWith('/.well-known/openid-configuration')) return Response.json({
                issuer: broker, authorization_endpoint: `${broker}/authorize`, token_endpoint: `${broker}/token`,
                jwks_uri: `${broker}/jwks`, id_token_signing_alg_values_supported: ['RS256'],
                code_challenge_methods_supported: ['S256'],
            });
            if (url === `${broker}/jwks`) return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' }] });
            if (url === `${broker}/token`) {
                tokenRequest();
                const params = new URLSearchParams(String(options?.body));
                if (redeemed || params.get('code_verifier') !== verifier || params.get('code') !== 'single-use') {
                    return Response.json({ error: 'invalid_grant' }, { status: 400 });
                }
                redeemed = true;
                return Response.json({
                    access_token: 'mock-access', token_type: 'Bearer',
                    id_token: jwt.sign({ ...claims, nonce }, privateKey,
                        { issuer: broker, audience: 'qsvc', algorithm: 'RS256', keyid: 'test-key', expiresIn }),
                });
            }
            throw new Error('Unexpected broker request');
        });
        return tokenRequest;
    }

    it('accepts a signed token and rejects replay of the code', async () => {
        fakeBroker();
        await expect(exchangeBrokerCode(callback, 'expected-state', 'expected-nonce', verifier)).resolves.toMatchObject(claims);
        await expect(exchangeBrokerCode(callback, 'expected-state', 'expected-nonce', verifier)).rejects.toThrow();
    });
    it('rejects a state mismatch before redeeming the code', async () => {
        const tokenRequest = fakeBroker();
        await expect(exchangeBrokerCode(callback, 'wrong-state', 'expected-nonce', verifier)).rejects.toThrow();
        expect(tokenRequest).not.toHaveBeenCalled();
    });
    it('rejects a signed token with a mismatched nonce', async () => {
        fakeBroker('wrong-nonce');
        await expect(exchangeBrokerCode(callback, 'expected-state', 'expected-nonce', verifier)).rejects.toThrow();
    });
    it('rejects an expired signed token', async () => {
        fakeBroker('expected-nonce', -300);
        await expect(exchangeBrokerCode(callback, 'expected-state', 'expected-nonce', verifier)).rejects.toThrow();
    });
});
