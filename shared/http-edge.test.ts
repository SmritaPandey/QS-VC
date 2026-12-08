import { describe, expect, it } from 'vitest';
import { corsOrigins, trustProxyHops } from './http-edge.cjs';

const hosted = ['http://localhost:5173', 'https://qs-vc.vercel.app'];

describe('CORS origins', () => {
    it('on-prem trusts only the configured site, never public preview hosts or localhost', () => {
        expect(corsOrigins({ QSVC_DEPLOYMENT: 'onprem', CORS_ORIGINS: 'https://10.20.0.15' }, hosted)).toEqual(['https://10.20.0.15']);
        expect(corsOrigins({ QSVC_DEPLOYMENT: 'onprem' }, hosted)).toEqual([]);
    });

    it('on-prem refuses a wildcard origin', () => {
        expect(() => corsOrigins({ QSVC_DEPLOYMENT: 'onprem', CORS_ORIGINS: '*' }, hosted)).toThrow('explicit CORS_ORIGINS');
    });

    it('keeps the hosted behaviour: configured origins plus built-in defaults', () => {
        expect(corsOrigins({ CORS_ORIGINS: 'https://qsvcmeet.com' }, hosted)).toEqual(['https://qsvcmeet.com', ...hosted]);
        expect(corsOrigins({ CORS_ORIGINS: '*' }, hosted)).toBe(true);
    });
});

describe('reverse-proxy hops', () => {
    it('defaults to one proxy and accepts an explicit count', () => {
        expect(trustProxyHops({})).toBe(1);
        expect(trustProxyHops({ TRUST_PROXY_HOPS: '0' })).toBe(0);
        expect(trustProxyHops({ TRUST_PROXY_HOPS: '2' })).toBe(2);
    });

    it('rejects values Express would read as "trust everything"', () => {
        expect(() => trustProxyHops({ TRUST_PROXY_HOPS: 'true' })).toThrow();
        expect(() => trustProxyHops({ TRUST_PROXY_HOPS: '10.0.0.0/8' })).toThrow();
    });
});
