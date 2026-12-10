import { describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import { createLiveStreaming, liveDestination } from './live-streaming.js';

describe('per-broadcast destination validation', () => {
    it('accepts a full URL for the selected provider', () => {
        const youtube = 'rtmps://a.rtmps.youtube.com:443/live2/test-key';
        const youtubeBackup = '  rtmps://x.rtmps.youtube.com/live2/backup-key  ';
        const facebook = 'rtmps://live-api-s.facebook.com:443/rtmp/test-key?s_bl=1';
        const custom = 'rtmps://ingest.example.com/live/custom-stream-key';
        expect(liveDestination('youtube', youtube)).toBe(youtube);
        expect(liveDestination('youtube', youtubeBackup)).toBe('rtmps://x.rtmps.youtube.com/live2/backup-key');
        expect(liveDestination('facebook', facebook)).toBe(facebook);
        expect(liveDestination('facebook', youtube)).toBeNull();
        expect(liveDestination('custom', custom)).toBe(custom);
    });

    it.each([
        'rtmps://localhost/live/key',
        'rtmps://127.0.0.1/live/key',
        'rtmps://10.0.0.1/live/key',
        'rtmps://192.168.1.50/live/key',
        'rtmps://172.16.0.4/live/key',
        'rtmps://169.254.169.254/live/key',
        'rtmps://[::1]/live/key',
        'rtmps://ingest.internal/live/key',
        'rtmps://public.example.com/',
        'rtmps://public.example.com/live/../key',
    ])('blocks unsafe or incomplete custom RTMPS destination %s', value => {
        expect(liveDestination('custom', value)).toBeNull();
    });

    it.each([
        undefined, 'rtmp://a.rtmps.youtube.com/live2/test-key',
        'rtmps://a.rtmps.youtube.com/live2/', 'rtmps://a.rtmps.youtube.com:8443/live2/test-key',
        'rtmps://a.rtmps.youtube.com.example.test/live2/test-key',
        'rtmps://user@a.rtmps.youtube.com/live2/test-key',
        'rtmps://a.rtmps.youtube.com/live2/../test-key',
    ])('rejects an unsupported destination', value => {
        expect(liveDestination('youtube', value)).toBeNull();
    });
});

async function listenRouter(options: {
    env?: Record<string, string>;
    encoderAvailable?: () => boolean;
    feature?: 'allow' | 'deny' | 'unauthorized';
    meeting?: { hostId: string | null; status: string; settings?: Record<string, boolean> } | null;
} = {}) {
    const ls = createLiveStreaming({
        authenticate: async () => ({ sub: 'host-1', tenantId: 'tenant-1' }),
        authorizeFeature: async () => options.feature ?? 'allow',
        meeting: async () => options.meeting === undefined ? { hostId: 'host-1', status: 'active', settings: { e2eeRequired: false } } : options.meeting,
        environment: options.env ?? {},
        encoderAvailable: options.encoderAvailable ?? (() => true),
    });
    const app = express();
    app.use('/api/live-streams', ls.router);
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { base: `http://127.0.0.1:${port}/api/live-streams`, close: () => { ls.close(); server.close(); } };
}

describe('live streaming readiness and diagnostics', () => {
    it('enables live streaming automatically when encoder is available unless explicitly disabled', async () => {
        const defaultOn = await listenRouter({ env: {} });
        try {
            const res = await fetch(`${defaultOn.base}/QS-TEST`, { headers: { Authorization: 'Bearer tok' } });
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ providers: ['youtube', 'facebook', 'custom'], encoderAvailable: true });
        } finally { defaultOn.close(); }

        const optOut = await listenRouter({ env: { QSVC_LIVE_STREAMING_ENABLED: 'false' } });
        try {
            const res = await fetch(`${optOut.base}/QS-TEST`, { headers: { Authorization: 'Bearer tok' } });
            expect(res.status).toBe(200);
            expect(await res.json()).toMatchObject({ encoderAvailable: false, encoderReason: 'disabled' });
        } finally { optOut.close(); }

        const missingBin = await listenRouter({ encoderAvailable: () => false });
        try {
            const res = await fetch(`${missingBin.base}/QS-TEST`, { headers: { Authorization: 'Bearer tok' } });
            expect(res.status).toBe(200);
            expect(await res.json()).toMatchObject({ encoderAvailable: false, encoderReason: 'missing_encoder' });
        } finally { missingBin.close(); }
    });

    it('returns explicit actionable error codes for plan, host, status, and E2EE checks', async () => {
        const noAuth = await listenRouter();
        try {
            const r1 = await fetch(`${noAuth.base}/QS-TEST`);
            expect(r1.status).toBe(401);
            expect(await r1.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
        } finally { noAuth.close(); }

        const denyPlan = await listenRouter({ feature: 'deny' });
        try {
            const r2 = await fetch(`${denyPlan.base}/QS-TEST`, { headers: { Authorization: 'Bearer tok' } });
            expect(r2.status).toBe(403);
            expect(await r2.json()).toMatchObject({ code: 'UPGRADE_REQUIRED', feature: 'cloud_recording', requiredPlan: 'basic' });
        } finally { denyPlan.close(); }

        const e2eeOn = await listenRouter({ meeting: { hostId: 'host-1', status: 'active', settings: { e2eeRequired: true } } });
        try {
            const r3 = await fetch(`${e2eeOn.base}/QS-TEST`, { headers: { Authorization: 'Bearer tok' } });
            expect(r3.status).toBe(409);
            expect(await r3.json()).toMatchObject({ code: 'E2EE_REQUIRED' });
        } finally { e2eeOn.close(); }

        const waiting = await listenRouter({ meeting: { hostId: 'host-1', status: 'waiting', settings: { e2eeRequired: false } } });
        try {
            const r4 = await fetch(`${waiting.base}/QS-TEST`, { headers: { Authorization: 'Bearer tok' } });
            expect(r4.status).toBe(409);
            expect(await r4.json()).toMatchObject({ code: 'MEETING_NOT_ACTIVE', meetingStatus: 'waiting' });
        } finally { waiting.close(); }
    });
});
