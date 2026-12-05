import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Plan } from '../../../shared/entitlements.cjs';
import { createRecordingApp } from './app.js';
import type { RecordingStorage, StoredObject } from './storage.js';

const video = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(12)]);
const objects = new Map<string, StoredObject>();
let unavailable = false;
let recordingAllowed = true;
let hostPlan: Plan = 'basic';
const storage: RecordingStorage = {
    async put(key, body, type, ifAbsent) { if (unavailable) throw Error('S3 unavailable'); if (ifAbsent && objects.has(key)) throw { $metadata: { httpStatusCode: 412 } }; objects.set(key, { body, type, size: body.length, modified: new Date() }); },
    async get(key) { return objects.get(key) || null; },
    async head(key) { return objects.get(key) || null; },
    async remove(key) { objects.delete(key); },
    async list(prefix) { return { objects: [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, item]) => ({ key, size: item.size, modified: item.modified })) }; },
    async playback(key) { return `https://private.example/${key}?signed=yes`; },
};
async function listen(app: ReturnType<typeof createRecordingApp>) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing server address');
    return { server, base: `http://127.0.0.1:${address.port}` };
}
async function close(server: Server) { if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve())); }

it('persists private on-prem recordings and serves signed, range-capable media', async () => {
    const localStorageDirectory = await mkdtemp(join(tmpdir(), 'qsvc-test-recording-'));
    const localApp = () => createRecordingApp({
        localStorageDirectory,
        authenticate: async authorization => ({ sub: 'host', tenantId: authorization === 'Bearer other' ? 'other-site' : 'site', plan: 'basic' }),
        authorizeFeature: async () => 'allow',
        meeting: async () => ({ hostId: 'host', status: 'active' }),
    });
    const first = await listen(localApp());
    let second: Awaited<ReturnType<typeof listen>> | undefined;
    const auth = { Authorization: 'Bearer host' };
    try {
        const created = await fetch(first.base + '/api/recordings/SITE', {
            method: 'POST', headers: { ...auth, 'Content-Type': 'video/webm' }, body: video,
        });
        expect(created.status).toBe(201);
        const { id } = await created.json() as { id: string };
        const path = '/api/recordings/SITE/' + id;
        const old = await (await fetch(first.base + path + '/playback', { headers: auth })).json() as { url: string };
        expect((await fetch(first.base + old.url)).status).toBe(200);
        await close(first.server);

        second = await listen(localApp());
        const { base } = second;
        expect((await fetch(base + old.url)).status).toBe(404);
        expect((await fetch(base + path + '/playback', { headers: { Authorization: 'Bearer other' } })).status).toBe(404);
        const listed = await (await fetch(base + '/api/recordings/mine', { headers: auth })).json() as { recordings: unknown[] };
        expect(listed.recordings).toEqual([expect.objectContaining({ id, meetingCode: 'SITE', size: video.length })]);
        const { url } = await (await fetch(base + path + '/playback', { headers: auth })).json() as { url: string };
        const mediaUrl = new URL(url, base);
        const token = mediaUrl.searchParams.get('token')!;
        mediaUrl.searchParams.set('token', (token.startsWith('A') ? 'B' : 'A') + token.slice(1));
        expect((await fetch(mediaUrl)).status).toBe(404);
        const result = await fetch(base + url, { headers: { Range: 'bytes=0-3' } });
        expect(result.status).toBe(206);
        expect(result.headers.get('content-type')).toBe('video/webm');
        expect(result.headers.get('cache-control')).toBe('no-store');
        expect(Buffer.from(await result.arrayBuffer())).toEqual(video.subarray(0, 4));
        expect((await fetch(base + path, { headers: auth, method: 'DELETE' })).status).toBe(204);
        expect((await fetch(base + url)).status).toBe(404);
    } finally {
        await close(first.server);
        if (second) await close(second.server);
        await rm(localStorageDirectory, { recursive: true, force: true });
    }
});

describe('private cloud recordings', () => {
    let server: Server, base: string;
    beforeAll(async () => {
        ({ server, base } = await listen(createRecordingApp({
            storage, maxUploadBytes: 1024,
            authenticate: async authorization => authorization === 'Bearer expired' ? null : { sub: authorization === 'Bearer other' ? 'other' : 'host', tenantId: 'tenant', plan: hostPlan },
            authorizeFeature: async () => recordingAllowed ? 'allow' : 'deny',
            meeting: async code => code === 'MISSING' ? null : { hostId: 'host', status: code === 'ENDED' ? 'ended' : code === 'CANCELLED' ? 'cancelled' : 'active', settings: code === 'NO-RECORD' ? { recording_allowed: false } : {} },
        })));
    });
    afterAll(async () => { await close(server); });
    const request = (path: string, method = 'GET', body?: Buffer, token = 'host', type = 'video/webm') => fetch(`${base}/api/recordings${path}`, {
        method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': type }, ...(body ? { body } : {}),
    });
    async function upload() {
        const response = await request('/DEMO', 'POST', video);
        expect(response.status).toBe(201);
        return await response.json() as { id: string; meetingCode: string; size: number; format: string };
    }
    it('requires a current authenticated meeting owner before reading or writing', async () => {
        for (const token of ['', 'expired']) expect((await request('/DEMO', 'POST', video, token)).status).toBe(401);
        expect((await request('/DEMO', 'POST', video, 'other')).status).toBe(404);
        expect((await request('/meeting/DEMO', 'GET', undefined, 'other')).status).toBe(404);
        expect((await request('/MISSING', 'POST', video)).status).toBe(404);
        expect((await request('/NO-RECORD', 'POST', video)).status).toBe(403);
        expect(objects.size).toBe(0);
    });
    it('rejects uploads from accounts without recording access', async () => {
        recordingAllowed = false;
        try {
            const response = await request('/DEMO', 'POST', video);
            expect(response.status).toBe(403);
            expect(await response.json()).toEqual({ code: 'UPGRADE_REQUIRED', requiredPlan: 'basic', feature: 'cloud_recording' });
            expect(objects.size).toBe(0);
        } finally { recordingAllowed = true; }
    });
    it('rejects malformed media, unsupported MIME and over-limit uploads', async () => {
        expect((await request('/DEMO', 'POST', video, 'host', 'application/json')).status).toBe(415);
        expect((await request('/DEMO', 'POST', Buffer.alloc(16))).status).toBe(415);
        expect((await request('/DEMO', 'POST', Buffer.alloc(1025))).status).toBe(413);
        expect(objects.size).toBe(0);
    });
    it('stores video privately, lists only recording metadata and issues owner playback URLs', async () => {
        const item = await upload();
        expect(item).toMatchObject({ meetingCode: 'DEMO', size: video.length, format: 'webm' });
        const listed = await (await request('/meeting/DEMO')).json() as { recordings: { id: string; size: number }[] };
        expect(listed.recordings).toEqual([expect.objectContaining({ id: item.id, size: video.length })]);
        expect(JSON.stringify(listed)).not.toContain('private.example');
        const playback = await (await request(`/DEMO/${item.id}/playback`)).json();
        expect(playback).toMatchObject({ url: expect.stringContaining('signed=yes'), expiresIn: 300 });
        expect((await request(`/DEMO/${item.id}/playback`, 'GET', undefined, 'other')).status).toBe(404);
        expect((await request(`/DEMO/${item.id}`, 'DELETE', undefined, 'other')).status).toBe(404);
    });
    it('lists account recordings across meetings and isolates the library by owner', async () => {
        await upload();
        const otherMeeting = await request('/SECOND', 'POST', video);
        expect(otherMeeting.status).toBe(201);
        const list = await (await request('/mine')).json() as { recordings: { meetingCode: string }[] };
        expect(list.recordings.map(item => item.meetingCode)).toEqual(expect.arrayContaining(['SECOND', 'DEMO']));
        const otherLibrary = await (await request('/mine', 'GET', undefined, 'other')).json();
        expect(otherLibrary).toMatchObject({ recordings: [] });
        expect((await request('/mine', 'GET', undefined, '')).status).toBe(401);
    });
    it.each([
        ['basic', 2], ['starter', 5], ['pro', 15], ['business', 50], ['enterprise', 100],
    ] as const)('allows %s to fill its %i GiB allowance and blocks the next upload', async (plan, quota) => {
        hostPlan = plan;
        const original = new Map(objects);
        objects.clear();
        try {
            const seeded = await request('/QUOTA-SEED', 'POST', video);
            expect(seeded.status).toBe(201);
            const [[key, saved]] = objects;
            objects.set(key, { ...saved, size: quota * 1024 ** 3 - video.length });

            expect(await (await request('/capacity/DEMO')).json()).toEqual({ remainingBytes: video.length });
            expect((await request('/DEMO', 'POST', video)).status).toBe(201);
            expect(await (await request('/capacity/DEMO')).json()).toEqual({ remainingBytes: 0 });
            const rejected = await request('/DEMO', 'POST', video);
            expect(rejected.status).toBe(409);
            expect(await rejected.json()).toMatchObject({ code: 'RECORDING_QUOTA_EXCEEDED' });

            const { id } = await seeded.json() as { id: string };
            recordingAllowed = false;
            expect((await request(`/QUOTA-SEED/${id}/playback`)).status).toBe(200);
            expect((await request(`/QUOTA-SEED/${id}`, 'DELETE')).status).toBe(204);
            recordingAllowed = true;
            expect((await request('/DEMO', 'POST', video)).status).toBe(201);
        } finally {
            objects.clear();
            for (const [key, value] of original) objects.set(key, value);
            hostPlan = 'basic';
            recordingAllowed = true;
        }
    });
    it('creates explicit share links; replacement and revocation invalidate previous tokens', async () => {
        const item = await upload();
        const share = async () => await (await request(`/DEMO/${item.id}/share`, 'POST')).json() as { token: string };
        const first = await share();
        expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect((await request(`/shared/${first.token}`, 'GET', undefined, '')).status).toBe(200);
        expect([...objects.values()].some(value => Buffer.from(value.body).toString().includes(first.token))).toBe(false);
        const second = await share();
        expect(second.token).not.toBe(first.token);
        expect((await request(`/shared/${first.token}`, 'GET', undefined, '')).status).toBe(404);
        expect((await request(`/shared/${second.token}`, 'GET', undefined, '')).status).toBe(200);
        expect((await request(`/DEMO/${item.id}/share`, 'DELETE')).status).toBe(204);
        expect((await request(`/shared/${second.token}`, 'GET', undefined, '')).status).toBe(404);
    });
    it('deletion removes media and prevents shared access and playback', async () => {
        const item = await upload();
        const { token } = await (await request(`/DEMO/${item.id}/share`, 'POST')).json() as { token: string };
        expect((await request(`/DEMO/${item.id}`, 'DELETE')).status).toBe(204);
        expect((await request(`/DEMO/${item.id}/playback`)).status).toBe(404);
        expect((await request(`/shared/${token}`, 'GET', undefined, '')).status).toBe(404);
        const list = await (await request('/meeting/DEMO')).json() as { recordings: { id: string }[] };
        expect(list.recordings.some((value: { id: string }) => value.id === item.id)).toBe(false);
    });
    it('returns an actionable error if cloud storage fails without reporting success', async () => {
        unavailable = true;
        try { expect((await request('/DEMO', 'POST', video)).status).toBe(503); }
        finally { unavailable = false; }
    });
    it('saves final video after meeting end and retries without overwriting the existing object', async () => {
        const id = '11111111-1111-4111-8111-111111111111';
        const send = (body: Buffer, uploadId = id) => fetch(`${base}/api/recordings/ENDED`, { method: 'POST', headers: { Authorization: 'Bearer host', 'Content-Type': 'video/webm', 'X-Recording-Id': uploadId }, body });
        expect((await send(video)).status).toBe(201);
        expect((await send(video)).status).toBe(200);
        const list = await (await request('/meeting/ENDED')).json() as { recordings: { id: string }[] };
        expect(list.recordings).toHaveLength(1);
        expect(list.recordings[0].id).toBe(id);
        const changed = Buffer.concat([video, Buffer.from('different')]);
        expect((await send(changed)).status).toBe(409);
        expect((await send(video, 'invalid')).status).toBe(400);
        expect((await request('/CANCELLED', 'POST', video)).status).toBe(403);
        const stored = [...objects].find(([key]) => key.endsWith(`/ENDED/${id}.webm`))![1];
        expect(Buffer.from(stored.body)).toEqual(video);
    });
});

describe('configuration and auth verification', () => {
    it('fails closed without configured storage, including legacy unauthenticated APIs', async () => {
        const previous = process.env.RECORDING_BUCKET;
        delete process.env.RECORDING_BUCKET;
        const { server, base } = await listen(createRecordingApp());
        try {
            expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ recordingEnabled: false });
            expect((await fetch(`${base}/api/recordings/start`, { method: 'POST' })).status).toBe(503);
        } finally { await close(server); if (previous) process.env.RECORDING_BUCKET = previous; }
    });
    it('checks the auth service session and meeting owner, failing closed on upstream errors', async () => {
        const realFetch = globalThis.fetch;
        const app = createRecordingApp({ storage });
        const { server, base } = await listen(app);
        let verified = 0;
        vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            if (url.includes('/api/auth/me/entitlements')) return Response.json({ features: ['cloud_recording'] });
            if (url.includes('/api/auth/verify')) {
                verified++;
                return Response.json({ valid: true, payload: { sub: 'host', tenantId: 'tenant' } });
            }
            if (url.includes('/api/meetings/code/DEMO')) {
                expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer session');
                return Response.json({ hostId: 'host', status: 'active' });
            }
            return realFetch(input, init);
        });
        try {
            const response = await realFetch(`${base}/api/recordings/meeting/DEMO`, { headers: { Authorization: 'Bearer session' } });
            expect(response.status).toBe(200);
            expect(verified).toBe(1);
            vi.stubGlobal('fetch', async () => { throw Error('auth offline'); });
            expect((await realFetch(`${base}/api/recordings/meeting/DEMO`, { headers: { Authorization: 'Bearer session' } })).status).toBe(503);
        } finally { vi.unstubAllGlobals(); await close(server); }
    });
});
