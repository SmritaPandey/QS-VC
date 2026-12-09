import { describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { attachSignalingWebSocket, resolveClientAddress } from './ws-attach.js';

describe('signaling client address resolution', () => {
    const request = (headers: Record<string, string>, remoteAddress = '172.18.0.5') => ({
        headers,
        socket: { remoteAddress },
    }) as any;

    it('uses only the trusted client IP header configured by the deployment', () => {
        expect(resolveClientAddress(request({ 'x-qsvc-client-ip': '203.0.113.7' }), 'x-qsvc-client-ip'))
            .toBe('203.0.113.7');
    });

    it('uses the first X-Forwarded-For address only when the proxy header is explicitly trusted', () => {
        expect(resolveClientAddress(request({ 'x-forwarded-for': '203.0.113.8, 10.0.0.2' }), 'x-forwarded-for'))
            .toBe('203.0.113.8');
    });

    it('ignores attacker-supplied forwarding headers when no trusted proxy is configured', () => {
        expect(resolveClientAddress(request({ 'x-forwarded-for': '198.51.100.9' }, '172.18.0.5'), ''))
            .toBe('172.18.0.5');
    });
});

it('keeps a delayed client connected and resets the heartbeat on pong', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const server = createServer();
    const signaling = attachSignalingWebSocket(server);
    let client: WebSocket | undefined;
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing local port');
        client = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { autoPong: false });
        await once(client, 'open');
        await vi.advanceTimersByTimeAsync(20_000);
        const peer = [...signaling.clients][0];
        expect(peer.readyState).toBe(WebSocket.OPEN);
        const pong = once(peer, 'pong');
        client.pong();
        await pong;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(peer.readyState).toBe(WebSocket.OPEN);
        const closed = once(client, 'close');
        await vi.advanceTimersByTimeAsync(10_000);
        expect((await closed)[0]).toBe(1006);
    } finally {
        client?.terminate();
        await new Promise<void>(resolve => signaling.close(() => resolve()));
        await new Promise<void>(resolve => server.close(() => resolve()));
        vi.useRealTimers();
    }
});

it('keeps an active socket open on JSON-RPC message keepalive even if control pongs are delayed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const server = createServer();
    const signaling = attachSignalingWebSocket(server);
    let client: WebSocket | undefined;
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing local port');
        client = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { autoPong: false });
        await once(client, 'open');
        client.send(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'authenticate', params: { guest: true } }));
        await once(client, 'message');

        await vi.advanceTimersByTimeAsync(20_000);
        const peer = [...signaling.clients][0];
        expect(peer.readyState).toBe(WebSocket.OPEN);
        client.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }));
        const pingReply = JSON.parse(String((await once(client, 'message'))[0]));
        expect(pingReply.result?.ok).toBe(true);

        await vi.advanceTimersByTimeAsync(20_000);
        expect(peer.readyState).toBe(WebSocket.OPEN);
    } finally {
        client?.terminate();
        await new Promise<void>(resolve => signaling.close(() => resolve()));
        await new Promise<void>(resolve => server.close(() => resolve()));
        vi.useRealTimers();
    }
});
