vi.mock('../meeting-policy.js', () => ({
    loadMeetingPolicy: vi.fn().mockResolvedValue(null),
    reportMeetingStatus: vi.fn().mockResolvedValue(undefined),
    endHostedMeetingStatus: vi.fn().mockResolvedValue(undefined),
    verifySignalingAccess: vi.fn().mockResolvedValue({ allowed: true, isGuest: false })
}));
import { describe, it, expect, vi } from 'vitest';
vi.mock('../turn.js', () => ({ admittedPeerIceServers: vi.fn().mockResolvedValue({ iceServers: [], ttl: 3600 }) }));
vi.mock('../sfu-client.js', () => ({ sfuClient: {
    getRtpCapabilities: vi.fn().mockResolvedValue({ rtpCapabilities: {} }),
    createTransport: vi.fn().mockResolvedValue({ id: 'transport' }),
    removePeer: vi.fn().mockResolvedValue({}),
    closeProducer: vi.fn().mockResolvedValue({ closed: true }),
    setProducerPaused: vi.fn().mockResolvedValue({ paused: true }),
    produce: vi.fn().mockResolvedValue({ producerId: 'test-producer' }),
    consume: vi.fn().mockResolvedValue({ consumerId: 'test-consumer', producerId: 'test-producer', kind: 'audio', rtpParameters: {}, appData: {} }),
    polySnapshot: vi.fn().mockResolvedValue({ producers: [{ producerId: 'composite' }], roster: [{ callId: 'member' }], lobby: [{ callId: 'waiting' }] }),
    polyLobbyAction: vi.fn().mockResolvedValue({}),
    startPolyRoom: vi.fn().mockResolvedValue({}),
} }));
import { handleRpcMessage, handlePeerDisconnect } from './handler.js';
import { roomManager } from '../room-manager.js';
import { sfuClient } from '../sfu-client.js';
import { admittedPeerIceServers } from '../turn.js';
import meetingInvitation from '../../../../shared/meeting-invitation.cjs';
import { loadMeetingPolicy, endHostedMeetingStatus, verifySignalingAccess } from '../meeting-policy.js';

vi.mock('../openrouter.js', () => ({ askOpenRouter: vi.fn(), openRouterConfigured: vi.fn(() => true) }));
import { askOpenRouter } from '../openrouter.js';

const socket = () => ({ readyState: 1, send: vi.fn(), close: vi.fn() });
// Test browsers support encrypted media unless a test says otherwise (end-to-end encryption is on by default).
const rpc = (ws: any, state: any, method: string, params: any = {}) =>
    handleRpcMessage(ws, { jsonrpc: '2.0', id: 1, method, params: method === 'joinRoom' ? { supportsE2EE: true, ...params } : params }, state);

async function ownedWaitingRoom() {
    const code = `CANCEL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const room = roomManager.getOrCreateRoom(code);
    room.ownerUserId = 'owner';
    const ws = socket(), waiting: any = {};
    await rpc(ws, waiting, 'joinRoom', { meetingCode: code, displayName: 'Waiting guest' });
    const dashboard = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code };
    return { code, room, ws, waiting, dashboard };
}

describe('production meeting permissions', () => {
    it('disconnects waiting instant guests only after dashboard cancellation is persisted', async () => {
        const { code, room, ws, waiting, dashboard } = await ownedWaitingRoom();
        let saved!: () => void;
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'waiting', settings: {} } as any);
        vi.mocked(endHostedMeetingStatus).mockImplementationOnce(() => new Promise<void>(resolve => { saved = resolve; }));
        const result = rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code, action: 'cancel' });
        await vi.waitFor(() => expect(saved).toBeTypeOf('function'));
        expect(ws.close).not.toHaveBeenCalled();
        expect(room.waitingRoom.size).toBe(1);
        saved();
        expect((await result)?.result).toEqual({ cancelled: true });
        expect(endHostedMeetingStatus).toHaveBeenCalledWith(code, 'owner', 'tenant', 'cancel');
        expect(ws.send.mock.calls.map(([raw]) => JSON.parse(raw))).toContainEqual(expect.objectContaining({ method: 'rejected', params: { reason: 'Host cancelled the meeting' } }));
        expect(ws.close).toHaveBeenCalledWith(4000, 'Meeting cancelled');
        expect(room.waitingRoom.size).toBe(0);
        await handlePeerDisconnect(waiting);
    });

    it.each(['storage failure', 'non-host', 'cross-tenant'])('keeps waiting guests connected when cancellation fails: %s', async failure => {
        const { code, room, ws, waiting, dashboard } = await ownedWaitingRoom();
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'waiting', settings: {} } as any);
        if (failure === 'non-host') dashboard.authUser.sub = 'participant';
        else {
            if (failure === 'cross-tenant') dashboard.authUser.tenantId = 'other-tenant';
            vi.mocked(endHostedMeetingStatus).mockRejectedValueOnce(new Error('Cancellation not confirmed'));
        }
        expect((await rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code, action: 'cancel' }))?.error).toBeDefined();
        expect(ws.close).not.toHaveBeenCalled();
        expect(room.waitingRoom.size).toBe(1);
        await handlePeerDisconnect(waiting);
    });

    it.each(['policy', 'access'])('rejects a delayed %s result from a join begun before dashboard cancellation', async stage => {
        const { code, room, waiting, dashboard } = await ownedWaitingRoom();
        let complete!: (value: any) => void;
        const delayed = vi.fn(() => new Promise<any>(resolve => { complete = resolve; }));
        if (stage === 'policy') vi.mocked(loadMeetingPolicy).mockImplementationOnce(delayed);
        else vi.mocked(verifySignalingAccess).mockImplementationOnce(delayed);
        const newcomer: any = {};
        const joining = rpc(socket(), newcomer, 'joinRoom', { meetingCode: code, displayName: 'Late guest' });
        await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'waiting', settings: {} } as any);
        expect((await rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code, action: 'cancel' }))?.result).toEqual({ cancelled: true });
        complete(stage === 'policy' ? { hostId: 'owner', status: 'waiting', settings: {} } : { valid: true });
        expect((await joining)?.error?.message).toContain('cancelled');
        expect(newcomer.peerId).toBeUndefined();
        expect(room.waitingRoom.size).toBe(0);
        await handlePeerDisconnect(waiting);
    });

    it('allows a lost cancellation acknowledgement to be retried safely', async () => {
        const code = 'CANCEL-RETRY';
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'cancelled', settings: {} } as any);
        expect((await rpc(socket(), { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code }, 'endHostedMeeting', { meetingCode: code, action: 'cancel' }))?.result).toEqual({ cancelled: true });
        expect(loadMeetingPolicy).toHaveBeenCalledWith(code, true);
    });

    it('lets a ticket-bound persisted organiser end a live meeting without joining, disconnecting attendees and waiters', async () => {
        const hostWs = socket(), guestWs = socket(), waitingWs = socket(), dashboardWs = socket();
        const host: any = { authUser: { sub: 'host-user' } }, guest: any = {}, waiting: any = {};
        const code = `DASH-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        await rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        await rpc(guestWs, guest, 'joinRoom', { meetingCode: code, displayName: 'Guest' });
        await rpc(hostWs, host, 'admitPeer', { targetPeerId: guest.peerId });
        await rpc(waitingWs, waiting, 'joinRoom', { meetingCode: code, displayName: 'Waiting' });
        const room = roomManager.getRoom(host.roomId)!;
        room.ownerUserId = 'owner';
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', tenantId: 'tenant', status: 'active', settings: {} } as any);
        const dashboard = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code };
        expect((await rpc(dashboardWs, dashboard, 'endHostedMeeting', { meetingCode: code }))?.result).toEqual({ ended: true });
        expect(endHostedMeetingStatus).toHaveBeenCalledWith(code, 'owner', 'tenant', 'end');
        for (const ws of [hostWs, guestWs]) {
            expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).method === 'meetingEnded')).toBe(true);
            expect(ws.close).toHaveBeenCalledWith(4000, 'Meeting ended');
        }
        expect(waitingWs.send.mock.calls.some(([raw]) => JSON.parse(raw).method === 'rejected')).toBe(true);
        expect(waitingWs.close).toHaveBeenCalledWith(4000, 'Meeting ended');
        expect(room.peers.size).toBe(0); expect(room.waitingRoom.size).toBe(0); expect(room.hostStarted).toBe(false);
        expect(dashboardWs.close).not.toHaveBeenCalled();
        await handlePeerDisconnect(host); await handlePeerDisconnect(guest); await handlePeerDisconnect(waiting);
    });

    it.each([
        {},
        { authUser: { sub: 'owner', tenantId: 'tenant' } },
        { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: 'OTHER-CODE' },
        { authUser: { sub: 'participant', tenantId: 'tenant' }, expectedMeetingCode: 'ABC-123' },
        { authUser: { sub: 'participant', tenantId: 'tenant', role: 'admin' }, expectedMeetingCode: 'ABC-123' },
    ])('rejects dashboard ending without the persisted organiser, tenant and exact ticket binding: %s', async state => {
        const calls = vi.mocked(endHostedMeetingStatus).mock.calls.length;
        vi.mocked(loadMeetingPolicy).mockResolvedValue({ hostId: 'owner', tenantId: 'tenant', status: 'active', settings: {} } as any);
        try {
            expect((await rpc(socket(), state, 'endHostedMeeting', { meetingCode: 'ABC-123' }))?.error?.code).toBe(-32005);
            expect(endHostedMeetingStatus).toHaveBeenCalledTimes(calls);
        } finally { vi.mocked(loadMeetingPolicy).mockResolvedValue(null); }
    });

    it('uses the delegated administrator’s verified identity and rechecks the grant before ending', async () => {
        const code = `DELEGATE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const state = {
            authUser: { sub: 'delegate', tenantId: 'tenant', managedMeetingOwnerIds: ['owner'] },
            expectedMeetingCode: code,
        };
        const policy = { hostId: 'owner', status: 'active', settings: {} } as any;
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce(policy);
        vi.mocked(endHostedMeetingStatus).mockRejectedValueOnce(new Error('Delegation revoked'));
        expect((await rpc(socket(), state, 'endHostedMeeting', { meetingCode: code }))?.error?.message).toBe('Delegation revoked');
        expect(endHostedMeetingStatus).toHaveBeenLastCalledWith(code, 'delegate', 'tenant', 'end');

        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce(policy);
        expect((await rpc(socket(), state, 'endHostedMeeting', { meetingCode: code }))?.result).toEqual({ ended: true });
        expect(endHostedMeetingStatus).toHaveBeenLastCalledWith(code, 'delegate', 'tenant', 'end');
    });

    it('passes the verified tenant to storage and rejects a cross-tenant organiser spoof', async () => {
        const state = { authUser: { sub: 'owner', tenantId: 'other-tenant' }, expectedMeetingCode: 'ABC-123' };
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'active', settings: {} } as any);
        vi.mocked(endHostedMeetingStatus).mockRejectedValueOnce(new Error('Active meeting not found or not owned by you'));
        const result = await rpc(socket(), state, 'endHostedMeeting', { meetingCode: 'ABC-123' });
        expect(result?.error?.message).toContain('not owned by you');
        expect(endHostedMeetingStatus).toHaveBeenLastCalledWith('ABC-123', 'owner', 'other-tenant', 'end');
    });

    it('does not disconnect an active room when its end status cannot be saved', async () => {
        const ws = socket(), host: any = { authUser: { sub: 'host-user' } };
        const code = `FAIL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        await rpc(ws, host, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', tenantId: 'tenant', status: 'active', settings: {} } as any);
        vi.mocked(endHostedMeetingStatus).mockRejectedValueOnce(new Error('Storage unavailable'));
        const dashboard = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code };
        expect((await rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code }))?.error?.message).toBe('Storage unavailable');
        expect(ws.close).not.toHaveBeenCalled();
        expect(roomManager.getRoom(host.roomId)?.peers.size).toBe(1);
        await handlePeerDisconnect(host);
    });

    it('repeats a confirmed end safely, but rejects waiting meetings', async () => {
        const state = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: 'ABC-123' };
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', tenantId: 'tenant', status: 'ended', settings: {} } as any);
        expect((await rpc(socket(), state, 'endHostedMeeting', { meetingCode: 'ABC-123' }))?.result).toEqual({ ended: true });
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', tenantId: 'tenant', status: 'waiting', settings: {} } as any);
        expect((await rpc(socket(), state, 'endHostedMeeting', { meetingCode: 'ABC-123' }))?.error?.code).toBe(-32005);
    });

    it('does not register a host whose media setup finishes after the meeting ended', async () => {
        const ws = socket(), host: any = { authUser: { sub: 'host-user' } }, joining: any = { authUser: { sub: 'owner' } };
        const code = `RACE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        await rpc(ws, host, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        const room = roomManager.getRoom(host.roomId)!;
        room.ownerUserId = 'owner';
        let finish!: (value: unknown) => void;
        vi.mocked(sfuClient.getRtpCapabilities).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }) as any);
        const result = rpc(socket(), joining, 'joinRoom', { meetingCode: code, displayName: 'Owner', supportsE2EE: true });
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
        await rpc(ws, host, 'endMeeting');
        finish({ rtpCapabilities: {} });
        expect((await result)?.error?.message).toContain('ended');
        expect(room.peers.size).toBe(0);
        expect(joining.peerId).toBeUndefined();
        await handlePeerDisconnect(host);
    });

    it('rejects a delayed active-policy response from a join begun before the meeting ended', async () => {
        const code = `ACTIVE-RACE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const host: any = { authUser: { sub: 'host-user' } }, hostWs = socket();
        await rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        const room = roomManager.getRoom(host.roomId)!;
        room.ownerUserId = 'owner';
        let loaded!: (value: any) => void;
        vi.mocked(loadMeetingPolicy).mockImplementationOnce(() => new Promise(resolve => { loaded = resolve; }));
        const newcomer: any = { authUser: { sub: 'owner' } };
        const joining = rpc(socket(), newcomer, 'joinRoom', { meetingCode: code, displayName: 'Returning owner' });
        await vi.waitFor(() => expect(loaded).toBeTypeOf('function'));
        await rpc(hostWs, host, 'endMeeting');
        loaded({ hostId: 'owner', status: 'active', settings: {} });
        expect((await joining)?.error?.message).toContain('ended');
        expect(newcomer.peerId).toBeUndefined();
        expect(room.peers.size).toBe(0);
        await handlePeerDisconnect(host);
    });

    it('shares concurrent dashboard teardown and refuses later joins on the ended code', async () => {
        const code = `END-RACE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const host: any = { authUser: { sub: 'host-user' } }, hostWs = socket();
        await rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        const room = roomManager.getRoom(host.roomId)!;
        room.ownerUserId = 'owner';
        let removed!: () => void;
        const removeCalls = vi.mocked(sfuClient.removePeer).mock.calls.length;
        vi.mocked(sfuClient.removePeer).mockImplementationOnce(() => new Promise<void>(resolve => { removed = resolve; }) as any);
        const policy = { hostId: 'owner', status: 'active', settings: {} } as any;
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce(policy).mockResolvedValueOnce(policy);
        const dashboard = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code };
        const first = rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code });
        const second = rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code });
        await vi.waitFor(() => expect(removed).toBeTypeOf('function'));
        await Promise.resolve();
        expect(sfuClient.removePeer).toHaveBeenCalledTimes(removeCalls + 1);
        let secondFinished = false;
        void second.then(() => { secondFinished = true; });
        const early: any = { authUser: { sub: 'owner' } };
        expect((await rpc(socket(), early, 'joinRoom', { meetingCode: code, displayName: 'Too soon' }))?.error).toBeDefined();
        expect(secondFinished).toBe(false);
        removed();
        expect((await first)?.result).toEqual({ ended: true });
        expect((await second)?.result).toEqual({ ended: true });
        expect(room.peers.size).toBe(0);
        const restarted: any = { authUser: { sub: 'owner' } }, restartedWs = socket();
        expect((await rpc(restartedWs, restarted, 'joinRoom', { meetingCode: code, displayName: 'Returning owner' }))?.error?.message).toContain('has ended');
        expect(restarted.peerId).toBeUndefined();
        expect(restartedWs.close).not.toHaveBeenCalled();
        await handlePeerDisconnect(host); await handlePeerDisconnect(restarted);
    });

    it('keeps the dashboard persistence guard when an in-room end finishes first', async () => {
        const code = `SAVE-RACE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const host: any = { authUser: { sub: 'host-user' } }, hostWs = socket();
        await rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        roomManager.getRoom(host.roomId)!.ownerUserId = 'owner';
        const policy = { hostId: 'owner', status: 'active', settings: {} } as any;
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce(policy).mockResolvedValueOnce(policy);
        let saved!: () => void;
        const saveCalls = vi.mocked(endHostedMeetingStatus).mock.calls.length;
        vi.mocked(endHostedMeetingStatus).mockImplementationOnce(() => new Promise<void>(resolve => { saved = resolve; }));
        const dashboard = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code };
        const first = rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code });
        const second = rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code });
        await vi.waitFor(() => expect(saved).toBeTypeOf('function'));
        await rpc(hostWs, host, 'endMeeting');
        const early: any = { authUser: { sub: 'owner' } };
        expect((await rpc(socket(), early, 'joinRoom', { meetingCode: code, displayName: 'Early restart' }))?.error).toBeDefined();
        expect(endHostedMeetingStatus).toHaveBeenCalledTimes(saveCalls + 1);
        saved();
        expect((await first)?.result).toEqual({ ended: true });
        expect((await second)?.result).toEqual({ ended: true });
        const restarted: any = { authUser: { sub: 'owner' } };
        expect((await rpc(socket(), restarted, 'joinRoom', { meetingCode: code, displayName: 'Returning owner' }))?.error?.message).toContain('has ended');
        await handlePeerDisconnect(host); await handlePeerDisconnect(restarted);
    });

    it('rejects stale dashboard policy and joins after an in-room end', async () => {
        const code = `CONTROL-RACE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const host: any = { authUser: { sub: 'host-user' } }, hostWs = socket();
        await rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        const room = roomManager.getRoom(host.roomId)!;
        room.ownerUserId = 'owner';
        let loaded!: (value: any) => void;
        vi.mocked(loadMeetingPolicy).mockImplementationOnce(() => new Promise(resolve => { loaded = resolve; }));
        const saveCalls = vi.mocked(endHostedMeetingStatus).mock.calls.length;
        const dashboard = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code };
        const ending = rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code });
        await vi.waitFor(() => expect(loaded).toBeTypeOf('function'));
        await rpc(hostWs, host, 'endMeeting');
        const restarted: any = { authUser: { sub: 'owner' } }, restartedWs = socket();
        expect((await rpc(restartedWs, restarted, 'joinRoom', { meetingCode: code, displayName: 'Returning owner' }))?.error?.message).toContain('has ended');
        loaded({ hostId: 'owner', status: 'active', settings: {} });
        expect((await ending)?.error?.message).toContain('changed');
        expect(endHostedMeetingStatus).toHaveBeenCalledTimes(saveCalls);
        expect(restarted.peerId).toBeUndefined();
        expect(restartedWs.close).not.toHaveBeenCalled();
        await handlePeerDisconnect(host); await handlePeerDisconnect(restarted);
    });

    it.each(['guest', 'owner'])('blocks a stale %s policy response when cancellation happens before the first room is created', async actor => {
        const code = `EMPTY-RACE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        expect(roomManager.getRoomByCode(code)).toBeUndefined();
        let loaded!: (value: any) => void;
        vi.mocked(loadMeetingPolicy).mockImplementationOnce(() => new Promise(resolve => { loaded = resolve; }));
        const joiningState: any = actor === 'owner' ? { authUser: { sub: 'owner' } } : {};
        const joining = rpc(socket(), joiningState, 'joinRoom', { meetingCode: code, displayName: 'Old lookup' });
        await vi.waitFor(() => expect(loaded).toBeTypeOf('function'));
        vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'waiting', settings: {} } as any);
        const dashboard = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code };
        expect((await rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code, action: 'cancel' }))?.result).toEqual({ cancelled: true });
        loaded({ hostId: 'owner', status: 'waiting', settings: {} });
        expect((await joining)?.error?.message).toContain('cancelled');
        expect(joiningState.peerId).toBeUndefined();
        expect(roomManager.getRoomByCode(code)?.peers.size).toBe(0);
        expect(roomManager.getRoomByCode(code)?.waitingRoom.size).toBe(0);
    });

    it.each(['saved', 'failed'])('evicts an unused dashboard reservation after its grace period: %s', async outcome => {
        vi.useFakeTimers();
        try {
            const code = `EVICT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
            vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'waiting', settings: {} } as any);
            if (outcome === 'failed') vi.mocked(endHostedMeetingStatus).mockRejectedValueOnce(new Error('Storage unavailable'));
            const dashboard = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code };
            await rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code, action: 'cancel' });
            expect(roomManager.getRoomByCode(code)).toBeDefined();
            await vi.advanceTimersByTimeAsync(59999);
            expect(roomManager.getRoomByCode(code)).toBeDefined();
            await vi.advanceTimersByTimeAsync(1);
            expect(roomManager.getRoomByCode(code)).toBeUndefined();
        } finally { vi.useRealTimers(); }
    });

    it('refreshes an old empty-room expiry while a confirmed dashboard operation is pending', async () => {
        vi.useFakeTimers();
        try {
            const code = `RETAIN-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
            const room = roomManager.getOrCreateRoom(code);
            room.ownerUserId = 'owner';
            roomManager.scheduleEmptyRoomCleanup(room.id);
            await vi.advanceTimersByTimeAsync(59999);
            vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'waiting', settings: {} } as any);
            let saved!: () => void;
            vi.mocked(endHostedMeetingStatus).mockImplementationOnce(() => new Promise<void>(resolve => { saved = resolve; }));
            const dashboard = { authUser: { sub: 'owner', tenantId: 'tenant' }, expectedMeetingCode: code };
            const result = rpc(socket(), dashboard, 'endHostedMeeting', { meetingCode: code, action: 'cancel' });
            await Promise.resolve();
            expect(saved).toBeTypeOf('function');
            await vi.advanceTimersByTimeAsync(1000);
            expect(roomManager.getRoomByCode(code)).toBe(room);
            saved(); await result;
            await vi.advanceTimersByTimeAsync(60000);
            expect(roomManager.getRoomByCode(code)).toBeUndefined();
        } finally { vi.useRealTimers(); }
    });

    it('only issues relay credentials to the admitted socket, caching repeated requests', async () => {
        vi.mocked(admittedPeerIceServers).mockClear();
        const hostWs = socket(), waitingWs = socket(), host: any = { authUser: { sub: 'host-user' } }, waiting: any = {};
        const code = `turn-${crypto.randomUUID().slice(0, 10)}`;
        try {
            expect((await rpc(waitingWs, waiting, 'getIceServers'))?.error).toBeDefined();
            await rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Host' });
            await rpc(hostWs, host, 'updateSettings', { settings: { waitingRoomEnabled: true } });
            await rpc(waitingWs, waiting, 'joinRoom', { meetingCode: code, displayName: 'Waiting' });
            expect((await rpc(waitingWs, waiting, 'getIceServers'))?.error).toBeDefined();
            expect(admittedPeerIceServers).not.toHaveBeenCalled();
            await rpc(hostWs, host, 'admitPeer', { targetPeerId: waiting.peerId });
            expect((await rpc(socket(), waiting, 'getIceServers'))?.error).toBeDefined();
            expect((await rpc(waitingWs, waiting, 'getIceServers'))?.result).toHaveProperty('iceServers');
            await rpc(waitingWs, waiting, 'getIceServers');
            expect(admittedPeerIceServers).toHaveBeenCalledTimes(1);
            await handlePeerDisconnect(waiting);
            expect((await rpc(waitingWs, waiting, 'getIceServers'))?.error).toBeDefined();
        } finally { await handlePeerDisconnect(waiting); await handlePeerDisconnect(host); }
    });
    it('notifies queued guests when the host ends the meeting', async () => {
        const hostWs=socket(), guestWs=socket(), host:any={ authUser: { sub: 'host-user' } }, guest:any={};
        const code=`end-${crypto.randomUUID().slice(0,10)}`;
        await rpc(hostWs,host,'joinRoom',{meetingCode:code,displayName:'Host'});
        await rpc(hostWs,host,'updateSettings',{settings:{waitingRoomEnabled:true}});
        await rpc(guestWs,guest,'joinRoom',{meetingCode:code,displayName:'Guest'});
        expect((await rpc(hostWs,host,'endMeeting'))?.result.ended).toBe(true);
        expect(guestWs.send.mock.calls.some(([raw])=>JSON.parse(raw).method==='rejected')).toBe(true);
        expect(guestWs.close).toHaveBeenCalledWith(4000,'Meeting ended');
        expect(roomManager.getRoom(host.roomId)?.waitingRoom.size).toBe(0);
        await handlePeerDisconnect(host); await handlePeerDisconnect(guest);
    });
    it('retains queued guests when locked or full and reports admit-all failures', async () => {
        const hostWs = socket(), host: any = { authUser: { sub: 'host-user' } }, guests = [socket(), socket()], states: any[] = [{}, {}];
        const code = `admit-${crypto.randomUUID().slice(0, 10)}`;
        await rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        await rpc(hostWs, host, 'updateSettings', { settings: { waitingRoomEnabled: true } });
        for (let i=0;i<2;i++) await rpc(guests[i], states[i], 'joinRoom', { meetingCode: code, displayName: `Guest${i}` });
        const room = roomManager.getRoom(host.roomId)!;
        room.settings.locked = true;
        expect((await rpc(hostWs, host, 'admitPeer', { targetPeerId: states[0].peerId }))?.error).toBeDefined();
        expect(room.waitingRoom.size).toBe(2);
        room.settings.locked = false; room.settings.maxParticipants = 2;
        const result = await rpc(hostWs, host, 'admitAll');
        expect(result?.result.admitted).toBe(1); expect(result?.result.failed).toHaveLength(1);
        expect(room.waitingRoom.size).toBe(1); expect(room.peers.size).toBe(2);
        for (const state of states) await handlePeerDisconnect(state);
        await handlePeerDisconnect(host);
    });
    it('keeps a started meeting open after everyone leaves and restores it from its active status', async () => {
        const settings = { meetingKind: 'conference' as const, waitingRoomEnabled: true, allowChat: true, allowScreenShare: false, allowRecording: true };
        for (const restored of [false, true]) {
            const code = `REJOIN-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
            if (restored) {
                vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'active', settings });
            } else {
                const host = { authUser: { sub: 'owner' } };
                vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'waiting', settings });
                expect((await rpc(socket(), host, 'joinRoom', { meetingCode: code, displayName: 'Host' }))?.error).toBeUndefined();
                await handlePeerDisconnect(host);
            }
            const attendee = { authUser: { sub: 'attendee' } };
            const joined = await rpc(socket(), attendee, 'joinRoom', { meetingCode: code, displayName: 'Attendee' });
            expect(joined?.result?.roomId).toBeDefined();
            expect((await rpc(socket(), {}, 'joinRoom', { meetingCode: code, displayName: 'Guest' }))?.result.status).toBe('waiting');
            await handlePeerDisconnect(attendee);
        }
    });
    it('prevents co-hosts from managing hosts or fellow co-hosts but lets them end the meeting', async () => {
        const code = `roles-${crypto.randomUUID().slice(0, 10)}`;
        const sockets = [socket(),socket(),socket()], states: any[] = [{ authUser: { sub: 'host-user' } }, {}, {}];
        for(let i=0;i<3;i++) await rpc(sockets[i], states[i], 'joinRoom', { meetingCode: code, displayName: `User${i}` });
        for(let i=1;i<3;i++) await rpc(sockets[0], states[0], 'admitPeer', { targetPeerId: states[i].peerId });
        for(let i=1;i<3;i++) await rpc(sockets[0],states[0],'changeRole',{targetPeerId:states[i].peerId,newRole:'co-host'});
        for(const target of [states[0],states[2]]) {
            expect((await rpc(sockets[1],states[1],'kickPeer',{targetPeerId:target.peerId}))?.error?.code).toBe(-32005);
            expect((await rpc(sockets[1],states[1],'hostMutePeer',{targetPeerId:target.peerId}))?.error?.code).toBe(-32005);
        }
        expect(roomManager.getRoom(states[0].roomId)?.peers.size).toBe(3);
        expect((await rpc(sockets[1], states[1], 'endMeeting'))?.error).toBeUndefined();
        const returning = { authUser: { sub: 'host-user' } };
        expect((await rpc(socket(), returning, 'joinRoom', { meetingCode: code, displayName: 'Host' }))?.error?.message).toMatch(/ended/i);
        for(const state of states.reverse()) await handlePeerDisconnect(state);
    });
    it('routes collaboration only to joined peers in their own room', async () => {
        const a = socket(), b = socket(), visitor = socket();
        const sa: any = { authUser: { sub: 'host-a' } }, sb: any = { authUser: { sub: 'host-b' } };
        await rpc(a, sa, 'joinRoom', { meetingCode: `board-a-${crypto.randomUUID().slice(0, 8)}`, displayName: 'A' });
        await rpc(b, sb, 'joinRoom', { meetingCode: `board-b-${crypto.randomUUID().slice(0, 8)}`, displayName: 'B' });
        for (const state of [sa, sb]) roomManager.getRoom(state.roomId)!.settings.e2eeRequired = false;
        expect((await rpc(a, sa, 'collaborationAction', { type: 'notes:update', text: 'Private room A', version: 0 }))?.result.notes.text).toBe('Private room A');
        expect((await rpc(b, sb, 'getCollaborationState'))?.result.notes.text).toBe('');
        expect((await rpc(visitor, sa, 'getCollaborationState'))?.error).toBeDefined();
        expect((await rpc(visitor, {}, 'collaborationAction', { type: 'board:clear' }))?.error).toBeDefined();
        await handlePeerDisconnect(sa); await handlePeerDisconnect(sb);
    });
    it('validates host settings without mutating the room on invalid input', async () => {
        const ws = socket(), state: any = { authUser: { sub: 'host-user' } };
        await rpc(ws, state, 'joinRoom', { meetingCode: `settings-${crypto.randomUUID().slice(0, 12)}`, displayName: 'Host' });
        expect((await rpc(ws, state, 'updateSettings', { settings: { waitingRoomEnabled: 'false' } }))?.error).toBeDefined();
        expect(roomManager.getRoom(state.roomId)?.settings.waitingRoomEnabled).toBe(true);
        expect((await rpc(ws, state, 'updateSettings', { settings: { waitingRoomEnabled: false } }))?.error?.message).toContain('Host approval is required');
        expect(roomManager.getRoom(state.roomId)?.settings.waitingRoomEnabled).toBe(true);
        expect((await rpc(ws, state, 'updateSettings', { settings: { arbitrary: true } }))?.error).toBeDefined();
        expect((await rpc(ws, state, 'updateSettings', { settings: { maxParticipants: -1 } }))?.error).toBeDefined();
        expect((await rpc(ws, state, 'updateSettings', { settings: { waitingRoomEnabled: true } }))?.result.updated).toBe(true);
        await handlePeerDisconnect(state);
    });
    it('does not register a connection that closes during media setup', async () => {
        const ws = socket();
        const state: any = { authUser: { sub: 'host-user' } };
        const code = `test-${crypto.randomUUID().slice(0, 12)}`;
        const joined = rpc(ws, state, 'joinRoom', { meetingCode: code, displayName: 'Leaving' });
        ws.readyState = 3;
        expect((await joined)?.error?.message).toBe('Connection closed during join');
        expect(roomManager.getRoomByCode(code)?.peers.size).toBe(0);
        expect(state.peerId).toBeUndefined();
    });
    it('ignores client host roles and only allows the server host to promote members', async () => {
        const code = `test-${crypto.randomUUID().slice(0, 12)}`;
        const hostWs = socket(), memberWs = socket();
        const host: any = { authUser: { sub: 'host-user' } }, member: any = {};
        const first = await rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Demo host' });
        const second = await rpc(memberWs, member, 'joinRoom', { meetingCode: code, displayName: 'Demo guest', role: 'host' });
        expect(first?.result.role).toBe('host');
        expect(second?.result.status).toBe('waiting');
        await rpc(hostWs, host, 'admitPeer', { targetPeerId: member.peerId });
        expect(sent(memberWs).find(m => m.method === 'admitted')?.params.role).toBe('guest');
        expect((await rpc(memberWs, member, 'changeRole', { targetPeerId: member.peerId, newRole: 'co-host' }))?.error?.code).toBe(-32005);
        expect((await rpc(memberWs, member, 'muteAll'))?.error?.code).toBe(-32005);
        expect((await rpc(hostWs, host, 'changeRole', { targetPeerId: member.peerId, newRole: 'co-host' }))?.result.changed).toBe(true);
        expect((await rpc(memberWs, member, 'changeRole', { targetPeerId: host.peerId, newRole: 'member' }))?.error?.code).toBe(-32005);
        expect((await rpc(memberWs, member, 'muteAll'))?.result.mutedAll).toBe(true);
        expect((await rpc(memberWs, member, 'joinRoom', { meetingCode: code, displayName: 'Again' }))?.error).toBeDefined();
        await handlePeerDisconnect(host);
        expect(roomManager.getRoom(member.roomId)?.hostPeerId).toBe(member.peerId);
        await handlePeerDisconnect(member);
    });

    it('rejects concurrent joins and prevents waiting peers from sending chat', async () => {
        const code = `test-${crypto.randomUUID().slice(0, 12)}`;
        const hostWs = socket(), guestWs = socket();
        const host: any = { authUser: { sub: 'host-user' } }, guest: any = {};
        const [first, repeated] = await Promise.all([
            rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Host' }),
            rpc(hostWs, host, 'joinRoom', { meetingCode: code, displayName: 'Duplicate' }),
        ]);
        expect(first?.result.role).toBe('host');
        expect(repeated?.error).toBeDefined();
        await rpc(hostWs, host, 'updateSettings', { settings: { waitingRoomEnabled: true } });
        expect((await rpc(guestWs, guest, 'joinRoom', { meetingCode: code, displayName: 'Waiting', role: 'co-host' }))?.result.status).toBe('waiting');
        expect((await rpc(guestWs, guest, 'chatMessage', { content: 'Not admitted' }))?.error).toBeDefined();
        await rpc(hostWs, host, 'admitPeer', { targetPeerId: guest.peerId });
        expect((await rpc(guestWs, guest, 'chatMessage', { content: 'Admitted' }))?.error?.code).toBe(-32602); // Encrypted meetings reject legacy plaintext even after admission.
        expect((await rpc(guestWs, guest, 'muteAll'))?.error?.code).toBe(-32005);
        await handlePeerDisconnect(guest);
        await handlePeerDisconnect(host);
    });
});

const sent = (ws: any): any[] => ws.send.mock.calls.map(([raw]: [string]) => JSON.parse(raw));
const tick = (ms = 300) => new Promise(resolve => setTimeout(resolve, ms));

describe('private side conversations', () => {
    it('requires a signed-in host/co-host, invites only the chosen participant, and routes private audio only to the pair', async () => {
        const code = `private-${crypto.randomUUID().slice(0, 10)}`;
        const host = socket(), target = socket(), bystander = socket();
        const hostState: any = { authUser: { sub: 'host-user', plan: 'starter', status: 'paid_active' } };
        const targetState: any = {}, bystanderState: any = {};
        const caps = { codecs: [] };
        try {
            await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host', rtpCapabilities: caps });
            await rpc(target, targetState, 'joinRoom', { meetingCode: code, displayName: 'Target', rtpCapabilities: caps });
            await rpc(bystander, bystanderState, 'joinRoom', { meetingCode: code, displayName: 'Bystander', rtpCapabilities: caps });
            await rpc(host, hostState, 'admitPeer', { targetPeerId: targetState.peerId });
            await rpc(host, hostState, 'admitPeer', { targetPeerId: bystanderState.peerId });
            const room = roomManager.getRoom(hostState.roomId)!;
            room.peers.get(hostState.peerId)!.producers.set('host-mic', { id: 'host-mic', kind: 'audio', appData: { source: 'mic' } });
            room.peers.get(targetState.peerId)!.producers.set('target-mic', { id: 'target-mic', kind: 'audio', appData: { source: 'mic' } });

            const started = await rpc(host, hostState, 'startPrivateConversation', { targetPeerId: targetState.peerId });
            expect(started?.result).toMatchObject({ status: 'invited', durationMs: 1_800_000 });
            const conversationId = started?.result.conversationId;
            expect(sent(target).some(message => message.method === 'privateConversationInvite' && message.params.conversationId === conversationId)).toBe(true);
            expect(sent(bystander).some(message => message.method === 'privateConversationInvite')).toBe(false);

            const accepted = await rpc(target, targetState, 'acceptPrivateConversation', { conversationId });
            expect(accepted?.result).toMatchObject({ status: 'active', durationMs: 1_800_000 });
            expect(sfuClient.setProducerPaused).toHaveBeenCalledWith(hostState.roomId, hostState.peerId, 'host-mic', true);
            expect(sfuClient.setProducerPaused).toHaveBeenCalledWith(hostState.roomId, targetState.peerId, 'target-mic', true);
            expect(sent(bystander).some(message => message.method === 'privateConversationStarted')).toBe(false);
            expect((await rpc(host, hostState, 'setRecordingState', { recording: true }))?.error?.message).toContain('private conversation');

            const produced = await rpc(host, hostState, 'produce', { transportId: 'send', kind: 'audio', appData: { type: 'private-audio', conversationId } });
            expect(produced?.result.producerId).toBe('test-producer');
            expect(sent(target).some(message => message.method === 'newProducer' && message.params.appData?.type === 'private-audio')).toBe(true);
            expect(sent(bystander).some(message => message.method === 'newProducer' && message.params.appData?.type === 'private-audio')).toBe(false);
            expect((await rpc(host, hostState, 'setPrivateConversationMuted', { conversationId, muted: true }))?.result.muted).toBe(true);
            expect(sfuClient.setProducerPaused).toHaveBeenCalledWith(hostState.roomId, hostState.peerId, 'test-producer', true);

            expect((await rpc(target, targetState, 'consume', { producerPeerId: hostState.peerId, producerId: 'test-producer', rtpCapabilities: caps }))?.result.appData).toMatchObject({ type: 'private-audio', conversationId });
            expect((await rpc(bystander, bystanderState, 'consume', { producerPeerId: hostState.peerId, producerId: 'test-producer', rtpCapabilities: caps }))?.error?.code).toBe(-32005);

            expect((await rpc(host, hostState, 'closeProducer', { producerId: 'test-producer' }))?.result.closed).toBe(true);
            expect(sent(target).some(message => message.method === 'producerClosed' && message.params.producerId === 'test-producer')).toBe(true);
            expect(sent(bystander).some(message => message.method === 'producerClosed')).toBe(false);
            expect((await rpc(target, targetState, 'endPrivateConversation', { conversationId }))?.result.ended).toBe(true);
            expect(room.privateConversations.has(conversationId)).toBe(false);
            expect(room.peers.get(hostState.peerId)?.audioMuted).toBe(false);
            expect(sfuClient.setProducerPaused).toHaveBeenCalledWith(hostState.roomId, hostState.peerId, 'host-mic', false);
            expect(sfuClient.closeProducer).toHaveBeenCalledWith(hostState.roomId, hostState.peerId, 'test-producer');
            expect(sent(bystander).some(message => message.method === 'privateConversationEnded')).toBe(false);
        } finally {
            await handlePeerDisconnect(bystanderState); await handlePeerDisconnect(targetState); await handlePeerDisconnect(hostState);
        }
    });

    it('rejects unsigned hosts and declines private audio producers outside an active session', async () => {
        const code = `private-guard-${crypto.randomUUID().slice(0, 10)}`;
        const host = socket(), target = socket();
        const hostState: any = { authUser: { sub: 'host-user' } }, targetState: any = {};
        try {
            await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
            // Exercise the private-audio guard independently of the join policy.
            hostState.authUser = undefined;
            await rpc(target, targetState, 'joinRoom', { meetingCode: code, displayName: 'Target' });
            await rpc(host, hostState, 'admitPeer', { targetPeerId: targetState.peerId });
            expect((await rpc(host, hostState, 'startPrivateConversation', { targetPeerId: targetState.peerId }))?.error?.code).toBe(-32005);
            expect((await rpc(target, targetState, 'produce', { kind: 'audio', appData: { type: 'private-audio', conversationId: 'fake-session' } }))?.error?.code).toBe(-32005);
        } finally {
            await handlePeerDisconnect(targetState); await handlePeerDisconnect(hostState);
        }
    });

    it.each([{ source: 'screen' }, { type: 'screen' }])('does not end a replacement presentation when the previous SFU close finishes late: %j', async appData => {
        const code = `producer-race-${crypto.randomUUID().slice(0, 10)}`;
        const host = socket(), viewer = socket();
        const hostState: any = { authUser: { sub: 'host-user' } }, viewerState: any = {};
        let finishClose!: (result: any) => void;
        try {
            await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
            await rpc(viewer, viewerState, 'joinRoom', { meetingCode: code, displayName: 'Viewer' });
            await rpc(host, hostState, 'admitPeer', { targetPeerId: viewerState.peerId });
            const peer = roomManager.getRoom(hostState.roomId)!.peers.get(hostState.peerId)!;
            peer.producers.set('screen-old', { id: 'screen-old', kind: 'video', appData: { source: 'screen' } });
            peer.screenSharing = true;
            vi.mocked(sfuClient.closeProducer).mockImplementationOnce(() => new Promise(resolve => { finishClose = resolve; }));
            const pending = rpc(host, hostState, 'closeProducer', { producerId: 'screen-old' });
            await vi.waitFor(() => expect(finishClose).toBeTypeOf('function'));
            peer.producers.set('screen-new', { id: 'screen-new', kind: 'video', appData });
            finishClose({ closed: true });
            expect((await pending)?.result.closed).toBe(true);
            expect(peer.screenSharing).toBe(true);
            expect(peer.producers.has('screen-new')).toBe(true);
            expect(sent(viewer).some(message => message.method === 'producerClosed' && message.params.producerId === 'screen-old')).toBe(true);
            expect(sent(viewer).some(message => message.method === 'presenterChanged' && message.params.presenting === false)).toBe(false);
        } finally {
            await handlePeerDisconnect(viewerState); await handlePeerDisconnect(hostState);
        }
    });

    it('closes only the caller-owned producer and publishes the screen-share stop state', async () => {
        const code = `producer-close-${crypto.randomUUID().slice(0, 10)}`;
        const host = socket(), outsider = socket();
        const hostState: any = { authUser: { sub: 'host-user' } }, outsiderState: any = {};
        try {
            await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
            await rpc(outsider, outsiderState, 'joinRoom', { meetingCode: code, displayName: 'Guest' });
            await rpc(host, hostState, 'admitPeer', { targetPeerId: outsiderState.peerId });
            const room = roomManager.getRoom(hostState.roomId)!;
            room.peers.get(hostState.peerId)!.producers.set('screen-producer', { id: 'screen-producer', kind: 'video', appData: { type: 'screen' } });
            expect((await rpc(outsider, outsiderState, 'closeProducer', { producerId: 'screen-producer' }))?.error?.code).toBe(-32000);
            expect((await rpc(host, hostState, 'closeProducer', { producerId: 'screen-producer' }))?.result.closed).toBe(true);
            expect(sfuClient.closeProducer).toHaveBeenCalledWith(hostState.roomId, hostState.peerId, 'screen-producer');
            expect(sent(outsider).some(message => message.method === 'presenterChanged' && message.params.presenting === false)).toBe(true);
            expect(sent(outsider)).toContainEqual(expect.objectContaining({ method: 'producerClosed', params: { peerId: hostState.peerId, producerId: 'screen-producer', kind: 'video' } }));
            expect(sent(host).some(message => message.method === 'producerClosed')).toBe(false);
        } finally {
            await handlePeerDisconnect(outsiderState); await handlePeerDisconnect(hostState);
        }
    });
});

it('holds guests until the saved host starts the meeting, then knocks them when the waiting room is on', async () => {
    const { loadMeetingPolicy } = await import('../meeting-policy.js');
    vi.mocked(loadMeetingPolicy).mockResolvedValue({hostId:'owner',status:'waiting',settings:{meetingKind:'conference',waitingRoomEnabled:true,allowChat:false,allowScreenShare:true,allowRecording:false}});
    const code=`owner-${crypto.randomUUID().slice(0,10)}`;
    const guest=socket(), guestState:any={};
    try {
        expect((await rpc(guest,guestState,'joinRoom',{meetingCode:code,displayName:'Guest'}))?.result.status).toBe('waitingForHost');
        expect(roomManager.getRoom(guestState.roomId)?.peers.size).toBe(0);
        const host=socket(), hostState:any={authUser:{sub:'owner'}};
        const result=await rpc(host,hostState,'joinRoom',{meetingCode:code,displayName:'Owner'});
        expect(result?.result.role).toBe('host');
        expect(roomManager.getRoom(hostState.roomId)?.settings.allowChat).toBe(false);
        // Nobody is listed as knocking while they are only waiting for the host.
        await tick();
        expect(sent(guest).some(m => m.method === 'waitingStatus' && m.params.status === 'knocking')).toBe(true);
        expect(sent(host).some(m => m.method === 'waitingRoomPeer')).toBe(true);
        expect((await rpc(host,hostState,'getWaitingRoom'))?.result.waitingPeers).toHaveLength(1);
        expect((await rpc(host,hostState,'admitPeer',{targetPeerId:guestState.peerId}))?.result.admitted).toBe(true);
        await handlePeerDisconnect(guestState); await handlePeerDisconnect(hostState);
    } finally { vi.mocked(loadMeetingPolicy).mockResolvedValue(null); }
});

it('automatically admits a signed-in attendee who arrived before the host', async () => {
    const { loadMeetingPolicy } = await import('../meeting-policy.js');
    vi.mocked(loadMeetingPolicy).mockResolvedValue({hostId:'owner',status:'waiting',settings:{meetingKind:'conference',waitingRoomEnabled:true,allowChat:true,allowScreenShare:true,allowRecording:true}});
    const code=`auto-${crypto.randomUUID().slice(0,10)}`;
    const guest=socket(), guestState:any={authUser:{sub:'colleague'}}, host=socket(), hostState:any={authUser:{sub:'owner'}};
    try {
        expect((await rpc(guest,guestState,'joinRoom',{meetingCode:code,displayName:'Colleague'}))?.result.status).toBe('waitingForHost');
        await rpc(host,hostState,'joinRoom',{meetingCode:code,displayName:'Owner'});
        await tick();
        expect(sent(guest).some(m => m.method === 'admitted')).toBe(true);
        const room = roomManager.getRoom(hostState.roomId)!;
        expect(room.waitingRoom.has(guestState.peerId)).toBe(false);
        expect(room.peers.get(guestState.peerId)?.userId).toBe('colleague');
        await handlePeerDisconnect(guestState); await handlePeerDisconnect(hostState);
    } finally { vi.mocked(loadMeetingPolicy).mockResolvedValue(null); }
});

it('hands the host role to a co-host, then back to the owner when they return', async () => {
    const { loadMeetingPolicy } = await import('../meeting-policy.js');
    vi.mocked(loadMeetingPolicy).mockResolvedValue({hostId:'owner',status:'waiting',settings:{meetingKind:'conference',waitingRoomEnabled:true,allowChat:true,allowScreenShare:true,allowRecording:true}});
    const code=`cohost-${crypto.randomUUID().slice(0,10)}`;
    const host=socket(), hostState:any={authUser:{sub:'owner'}}, co=socket(), coState:any={};
    try {
        await rpc(host,hostState,'joinRoom',{meetingCode:code,displayName:'Owner'});
        await rpc(co,coState,'joinRoom',{meetingCode:code,displayName:'Deputy'});
        await rpc(host,hostState,'admitPeer',{targetPeerId:coState.peerId});
        await rpc(host,hostState,'changeRole',{targetPeerId:coState.peerId,newRole:'co-host'});
        await handlePeerDisconnect(hostState);
        const room = roomManager.getRoomByCode(code)!;
        expect(room.peers.get(coState.peerId)?.role).toBe('host');
        const back=socket(), backState:any={authUser:{sub:'owner'}};
        expect((await rpc(back,backState,'joinRoom',{meetingCode:code,displayName:'Owner'}))?.result.role).toBe('host');
        expect(room.peers.get(coState.peerId)?.role).toBe('co-host');
        expect(room.hostPeerId).toBe(backState.peerId);
        await handlePeerDisconnect(coState); await handlePeerDisconnect(backState);
    } finally { vi.mocked(loadMeetingPolicy).mockResolvedValue(null); }
});

it('enforces host management: mics, cameras, reactions and lowering hands', async () => {
    const code=`manage-${crypto.randomUUID().slice(0,10)}`;
    const host=socket(), hostState:any={ authUser: { sub: 'host-user' } }, guest=socket(), guestState:any={};
    await rpc(host,hostState,'joinRoom',{meetingCode:code,displayName:'Host'});
    await rpc(guest,guestState,'joinRoom',{meetingCode:code,displayName:'Guest'});
    await rpc(host,hostState,'admitPeer',{targetPeerId:guestState.peerId});
    expect((await rpc(host,hostState,'updateSettings',{settings:{allowMicrophone:false,allowCamera:false,allowReactions:false}}))?.result.updated).toBe(true);
    expect(sent(guest).filter(m => m.method === 'forceMute').map(m => m.params.kind).sort()).toEqual(['audio','video']);
    expect((await rpc(guest,guestState,'muteStateChanged',{kind:'audio',muted:false}))?.error?.message).toContain('microphones');
    expect((await rpc(guest,guestState,'muteStateChanged',{kind:'video',muted:false}))?.error?.message).toContain('cameras');
    expect((await rpc(guest,guestState,'produce',{kind:'audio',appData:{source:'mic'}}))?.error?.message).toContain('microphones');
    expect((await rpc(guest,guestState,'reaction',{emoji:'👍'}))?.error?.message).toContain('reactions');
    expect((await rpc(host,hostState,'muteStateChanged',{kind:'audio',muted:false}))?.result.ok).toBe(true);
    expect((await rpc(host,hostState,'reaction',{emoji:'👍'}))?.result.sent).toBe(true);
    await rpc(guest,guestState,'raiseHand',{raised:true});
    expect((await rpc(guest,guestState,'lowerHand',{}))?.error?.code).toBe(-32005);
    expect((await rpc(host,hostState,'lowerHand',{}))?.result.lowered).toBe(1);
    expect(roomManager.getRoom(hostState.roomId)?.peers.get(guestState.peerId)?.handRaised).toBe(false);
    expect((await rpc(host,hostState,'hostMutePeer',{targetPeerId:guestState.peerId,kind:'screen'}))?.error?.code).toBe(-32602);
    expect((await rpc(host,hostState,'hostMutePeer',{targetPeerId:guestState.peerId,kind:'video'}))?.result.muted).toBe(true);
    await rpc(host,hostState,'updateSettings',{settings:{allowMicrophone:true}});
    expect((await rpc(guest,guestState,'muteStateChanged',{kind:'audio',muted:false}))?.result.ok).toBe(true);
    await handlePeerDisconnect(guestState); await handlePeerDisconnect(hostState);
});

it('closes a new participant camera if the host revokes permission during SFU setup', async () => {
    const meetingCode = `camera-policy-${crypto.randomUUID().slice(0, 10)}`;
    const host = socket(), guest = socket();
    const hostState: any = { authUser: { sub: 'owner' } }, guestState: any = {};
    try {
        await rpc(host, hostState, 'joinRoom', { meetingCode, displayName: 'Host' });
        await rpc(guest, guestState, 'joinRoom', { meetingCode, displayName: 'Guest' });
        await rpc(host, hostState, 'admitPeer', { targetPeerId: guestState.peerId });
        vi.mocked(sfuClient.produce).mockImplementationOnce(async () => {
            await rpc(host, hostState, 'updateSettings', { settings: { allowCamera: false } });
            return { producerId: 'revoked-camera' };
        });
        expect((await rpc(guest, guestState, 'produce', { kind: 'video', appData: { source: 'camera' } }))?.error?.message).toContain('cameras');
        expect(sfuClient.closeProducer).toHaveBeenCalledWith(hostState.roomId, guestState.peerId, 'revoked-camera');
        expect(roomManager.getRoom(hostState.roomId)?.peers.get(guestState.peerId)?.producers.has('revoked-camera')).toBe(false);
        expect((await rpc(guest, guestState, 'produce', { kind: 'video', appData: { source: 'camera' } }))?.error?.code).toBe(-32004);
        await rpc(host, hostState, 'updateSettings', { settings: { allowCamera: true } });
        expect((await rpc(guest, guestState, 'produce', { kind: 'video', appData: { source: 'camera' } }))?.result.producerId).toBe('test-producer');
    } finally {
        await handlePeerDisconnect(guestState);
        await handlePeerDisconnect(hostState);
    }
});

it('applies participant chat changes to members and admitted guests while preserving host and co-host chat', async () => {
    const meetingCode = `chat-policy-${crypto.randomUUID().slice(0, 10)}`;
    const host = socket(), coHost = socket(), member = socket(), guest = socket();
    const hostState = { authUser: { sub: 'owner' } } as any;
    const coHostState = { authUser: { sub: 'deputy' } } as any;
    const memberState = { authUser: { sub: 'member' } } as any;
    const guestState: any = {};
    const attendees = [[coHost, coHostState], [member, memberState], [guest, guestState]];
    const chat = (ws: any, state: any) => rpc(ws, state, 'chatMessage', { content: 'Test chat' });
    try {
        await rpc(host, hostState, 'joinRoom', { meetingCode, displayName: 'Host' });
        for (const [ws, state] of attendees) {
            const join = await rpc(ws, state, 'joinRoom', { meetingCode, displayName: 'Attendee' });
            if (join?.result.status === 'waiting') {
                expect((await chat(ws, state))?.error?.code).toBe(-32000);
                await rpc(host, hostState, 'admitPeer', { targetPeerId: state.peerId });
            }
        }
        const room = roomManager.getRoom(hostState.roomId)!;
        room.settings.e2eeRequired = false;
        await rpc(host, hostState, 'changeRole', { targetPeerId: coHostState.peerId, newRole: 'co-host' });
        expect((await rpc(coHost, coHostState, 'updateSettings', { settings: { allowChat: false } }))?.result.updated).toBe(true);
        expect((await chat(host, hostState))?.result.sent).toBe(true);
        expect((await chat(coHost, coHostState))?.result.sent).toBe(true);
        expect((await chat(member, memberState))?.error?.code).toBe(-32004);
        expect((await chat(guest, guestState))?.error?.code).toBe(-32004);
        expect((await rpc(guest, guestState, 'updateSettings', { settings: { allowChat: true } }))?.error?.code).toBe(-32005);
        await rpc(host, hostState, 'updateSettings', { settings: { allowChat: true } });
        expect((await chat(member, memberState))?.result.sent).toBe(true);
        expect((await chat(guest, guestState))?.result.sent).toBe(true);
        expect((await chat(socket(), guestState))?.error?.code).toBe(-32000);
    } finally {
        for (const [, state] of attendees) await handlePeerDisconnect(state);
        await handlePeerDisconnect(hostState);
    }
});

it('does not let hosts disable approval or remove people from the waiting room', async () => {
    const code=`quick-${crypto.randomUUID().slice(0,10)}`;
    const host=socket(), hostState:any={ authUser: { sub: 'host-user' } }, guest=socket(), guestState:any={};
    await rpc(host,hostState,'joinRoom',{meetingCode:code,displayName:'Host'});
    await rpc(host,hostState,'updateSettings',{settings:{waitingRoomEnabled:true}});
    expect((await rpc(guest,guestState,'joinRoom',{meetingCode:code,displayName:'Guest'}))?.result.status).toBe('waiting');
    expect((await rpc(host,hostState,'updateSettings',{settings:{waitingRoomEnabled:false}}))?.error?.code).toBe(-32005);
    await tick(50);
    expect(sent(guest).some(m => m.method === 'admitted')).toBe(false);
    expect(roomManager.getRoom(hostState.roomId)?.waitingRoom.has(guestState.peerId)).toBe(true);
    await handlePeerDisconnect(guestState); await handlePeerDisconnect(hostState);
});

it('requires host admission for webinar guests even when the waiting room is off and denies guest publishing', async () => {
    const { loadMeetingPolicy } = await import('../meeting-policy.js');
    vi.mocked(loadMeetingPolicy).mockResolvedValue({ hostId: 'organiser', status: 'waiting', settings: {
        webinar: true, meetingKind: 'town_hall', waitingRoomEnabled: true, allowChat: true, allowScreenShare: true, allowRecording: false,
    } });
    const code = `webinar-${crypto.randomUUID().slice(0, 10)}`;
    const host = socket(), attendee = socket(), hostState: any = { authUser: { sub: 'organiser' } }, attendeeState: any = {};
    try {
        expect((await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Organiser' }))?.result.canPublish).toBe(true);
        expect((await rpc(attendee, attendeeState, 'joinRoom', { meetingCode: code, displayName: 'Attendee' }))?.result.status).toBe('waiting');
        expect((await rpc(host, hostState, 'admitPeer', { targetPeerId: attendeeState.peerId }))?.result.admitted).toBe(true);
        expect(attendee.send.mock.calls.map(([raw]) => JSON.parse(raw)).find(message => message.method === 'admitted')?.params.canPublish).toBe(false);
        expect((await rpc(attendee, attendeeState, 'produce', { kind: 'audio' }))?.error?.message).toContain('Only the webinar organiser');
        expect((await rpc(attendee, attendeeState, 'captionPublish', {}))?.error?.message).toContain('Only the webinar organiser');
    } finally {
        await handlePeerDisconnect(attendeeState);
        await handlePeerDisconnect(hostState);
        vi.mocked(loadMeetingPolicy).mockResolvedValue(null);
    }
});

it('keeps valid invitation links in the same queue until host approval and reports when they stay waiting', async () => {
    const { loadMeetingPolicy } = await import('../meeting-policy.js');
    const code = `invite-${crypto.randomUUID().slice(0, 10)}`;
    vi.mocked(loadMeetingPolicy).mockResolvedValue({ hostId: 'owner', status: 'waiting', settings: { meetingKind: 'conference', waitingRoomEnabled: true, allowChat: true, allowScreenShare: true, allowRecording: true } });
    const host = socket(), hostState: any = { authUser: { sub: 'owner' } };
    const invited = socket(), invitedState: any = {};
    const inviteToken = meetingInvitation.createMeetingInviteToken(code);
    try {
        await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Owner' });
        const join = await rpc(invited, invitedState, 'joinRoom', { meetingCode: code, displayName: 'Invitee', inviteToken });
        expect(join?.result.status).toBe('waiting');
        expect(roomManager.getRoom(hostState.roomId)?.peers.has(invitedState.peerId)).toBe(false);
        const waiting = (await rpc(host, hostState, 'getWaitingRoom'))?.result.waitingPeers[0];
        expect(waiting).toMatchObject({ peerId: invitedState.peerId, invited: true, reviewed: false });
        expect((await rpc(host, hostState, 'keepWaiting', { targetPeerId: invitedState.peerId }))?.result.keptWaiting).toBe(true);
        expect(sent(invited).some(message => message.method === 'waitingStatus' && message.params.status === 'keptWaiting')).toBe(true);
        expect((await rpc(host, hostState, 'getWaitingRoom'))?.result.waitingPeers[0]).toMatchObject({ invited: true, reviewed: true });
        expect((await rpc(host, hostState, 'admitPeer', { targetPeerId: invitedState.peerId }))?.result.admitted).toBe(true);
    } finally {
        await handlePeerDisconnect(invitedState); await handlePeerDisconnect(hostState);
        vi.mocked(loadMeetingPolicy).mockResolvedValue(null);
    }
});

it('caps co-hosts at five under simultaneous promotion requests', async () => {
    const code = `cohost-limit-${crypto.randomUUID().slice(0, 8)}`;
    const host = socket(), hostState: any = { authUser: { sub: 'host-user' } };
    await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
    const people = await Promise.all(Array.from({ length: 6 }, async (_, index) => {
        const ws = socket(), state: any = { authUser: { sub: `person-${index}` } };
        await rpc(ws, state, 'joinRoom', { meetingCode: code, displayName: `Person ${index + 1}` });
        return { ws, state };
    }));
    const outcomes = await Promise.all(people.map(({ state }) => rpc(host, hostState, 'changeRole', { targetPeerId: state.peerId, newRole: 'co-host' })));
    expect(outcomes.filter(outcome => outcome?.result?.changed)).toHaveLength(5);
    expect(outcomes.filter(outcome => outcome?.error?.message?.includes('up to 5 co-hosts'))).toHaveLength(1);
    const room = roomManager.getRoom(hostState.roomId)!;
    expect([...room.peers.values()].filter(peer => peer.role === 'host')).toHaveLength(1);
    expect([...room.peers.values()].filter(peer => peer.role === 'co-host')).toHaveLength(5);
    const remaining = people.find(({ state }) => room.peers.get(state.peerId)?.role === 'member')!;
    const coHost = people.find(({ state }) => room.peers.get(state.peerId)?.role === 'co-host')!;
    await rpc(host, hostState, 'changeRole', { targetPeerId: coHost.state.peerId, newRole: 'member' });
    expect((await rpc(host, hostState, 'changeRole', { targetPeerId: remaining.state.peerId, newRole: 'co-host' }))?.result.changed).toBe(true);
    for (const { state } of people.reverse()) await handlePeerDisconnect(state);
    await handlePeerDisconnect(hostState);
});

it('keeps one host when the signed-in owner returns after a platform administrator', async () => {
    const { loadMeetingPolicy } = await import('../meeting-policy.js');
    const code = `single-host-${crypto.randomUUID().slice(0, 8)}`;
    vi.mocked(loadMeetingPolicy).mockResolvedValue({ hostId: 'owner', status: 'waiting', settings: { meetingKind: 'conference', waitingRoomEnabled: true, allowChat: true, allowScreenShare: true, allowRecording: true } });
    const admin = socket(), adminState: any = { authUser: { sub: 'admin', role: 'admin', isPlatformAdmin: true } };
    const owner = socket(), ownerState: any = { authUser: { sub: 'owner' } };
    try {
        await rpc(admin, adminState, 'joinRoom', { meetingCode: code, displayName: 'Admin' });
        await rpc(owner, ownerState, 'joinRoom', { meetingCode: code, displayName: 'Owner' });
        const room = roomManager.getRoomByCode(code)!;
        expect(room.hostPeerId).toBe(ownerState.peerId);
        expect([...room.peers.values()].filter(peer => peer.role === 'host').map(peer => peer.id)).toEqual([ownerState.peerId]);
        expect(room.peers.get(adminState.peerId)?.role).toBe('co-host');
    } finally {
        await handlePeerDisconnect(ownerState); await handlePeerDisconnect(adminState);
        vi.mocked(loadMeetingPolicy).mockResolvedValue(null);
    }
});

it('spotlights for everyone, tracks presenters and clears both when people leave', async () => {
    const code=`spot-${crypto.randomUUID().slice(0,10)}`;
    const host=socket(), hostState:any={ authUser: { sub: 'host-user' } }, guest=socket(), guestState:any={};
    await rpc(host,hostState,'joinRoom',{meetingCode:code,displayName:'Host'});
    await rpc(guest,guestState,'joinRoom',{meetingCode:code,displayName:'Guest'});
    await rpc(host,hostState,'admitPeer',{targetPeerId:guestState.peerId});
    expect((await rpc(guest,guestState,'setSpotlight',{targetPeerId:hostState.peerId}))?.error?.code).toBe(-32005);
    expect((await rpc(host,hostState,'setSpotlight',{targetPeerId:'nobody'}))?.error?.code).toBe(-32602);
    expect((await rpc(host,hostState,'setSpotlight',{targetPeerId:guestState.peerId}))?.result.spotlightPeerId).toBe(guestState.peerId);
    expect(sent(guest).some(m => m.method === 'spotlightChanged' && m.params.peerId === guestState.peerId)).toBe(true);
    expect((await rpc(guest,guestState,'muteStateChanged',{kind:'screen',muted:true,presenting:true}))?.result.ok).toBe(true);
    expect((await rpc(host,hostState,'muteStateChanged',{kind:'screen',muted:true,presenting:true}))?.error).toBeUndefined();
    const attendee = roomManager.getRoom(hostState.roomId)!.peers.get(guestState.peerId)!;
    const attendeeRole = attendee.role;
    attendee.role = 'co-host';
    expect((await rpc(guest,guestState,'updateSettings',{settings:{allowScreenShare:true,allowFileShare:true}}))?.error?.code).toBe(-32005);
    attendee.role = attendeeRole;
    expect((await rpc(host,hostState,'updateSettings',{settings:{allowScreenShare:true}}))?.result.updated).toBe(true);
    const screen = { kind: 'video', appData: { source: 'screen' } };
    expect((await rpc(guest, guestState, 'produce', screen))?.result.producerId).toBe('test-producer');
    const room = roomManager.getRoom(hostState.roomId)!;
    expect(room.peers.get(guestState.peerId)?.screenSharing).toBe(true);
    expect(sent(host).some(m => m.method === 'presenterChanged' && m.params.presenting)).toBe(true);
    const late=socket(), lateState:any={};
    const joined = await rpc(late,lateState,'joinRoom',{meetingCode:code,displayName:'Late'});
    expect(joined?.result.status).toBe('waiting');
    await rpc(host,hostState,'admitPeer',{targetPeerId:lateState.peerId});
    const lateJoin = sent(late).find(message => message.method === 'admitted')?.params;
    expect(lateJoin?.spotlightPeerId).toBe(guestState.peerId);
    expect(lateJoin?.existingPeers.find((p: any) => p.peerId === guestState.peerId).screenSharing).toBe(true);
    await rpc(host,hostState,'updateSettings',{settings:{allowScreenShare:false}});
    expect(room.peers.get(guestState.peerId)?.screenSharing).toBe(false);
    expect(sfuClient.closeProducer).toHaveBeenCalledWith(room.id, guestState.peerId, 'test-producer');
    expect((await rpc(guest, guestState, 'produce', screen))?.error?.code).toBe(-32004);
    expect(room.peers.get(hostState.peerId)?.screenSharing).toBe(true);
    expect((await rpc(late,lateState,'muteStateChanged',{kind:'screen',muted:true,presenting:true}))?.error?.message).toContain('disabled');
    await handlePeerDisconnect(guestState);
    expect(room.spotlightPeerId).toBeNull();
    await handlePeerDisconnect(lateState); await handlePeerDisconnect(hostState);
});

it('lets webinar hosts invite attendees on stage, and removes their media when taken off stage', async () => {
    const { loadMeetingPolicy } = await import('../meeting-policy.js');
    vi.mocked(loadMeetingPolicy).mockResolvedValue({ hostId: 'organiser', status: 'waiting', settings: { webinar: true, meetingKind: 'town_hall', waitingRoomEnabled: true, allowChat: true, allowScreenShare: true, allowRecording: false } });
    const code = `stage-${crypto.randomUUID().slice(0, 10)}`;
    const host = socket(), attendee = socket(), hostState: any = { authUser: { sub: 'organiser' } }, attendeeState: any = {};
    try {
        await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Organiser' });
        await rpc(attendee, attendeeState, 'joinRoom', { meetingCode: code, displayName: 'Attendee' });
        await rpc(host, hostState, 'admitPeer', { targetPeerId: attendeeState.peerId });
        expect((await rpc(attendee, attendeeState, 'produce', { kind: 'audio' }))?.error?.message).toContain('Only the webinar organiser');
        expect((await rpc(attendee, attendeeState, 'setStage', { targetPeerId: attendeeState.peerId, onStage: true }))?.error?.code).toBe(-32005);
        expect((await rpc(host, hostState, 'setStage', { targetPeerId: attendeeState.peerId, onStage: true }))?.result.onStage).toBe(true);
        expect(sent(attendee).find(m => m.method === 'stageChanged')?.params.canPublish).toBe(true);
        expect((await rpc(attendee, attendeeState, 'produce', { kind: 'audio' }))?.error?.message ?? '').not.toContain('Only the webinar organiser');
        await rpc(host, hostState, 'setStage', { targetPeerId: attendeeState.peerId, onStage: false });
        expect(sent(attendee).filter(m => m.method === 'forceMute' && m.params.reason === 'stage')).toHaveLength(2);
        expect((await rpc(attendee, attendeeState, 'produce', { kind: 'audio' }))?.error?.message).toContain('Only the webinar organiser');
    } finally {
        await handlePeerDisconnect(attendeeState); await handlePeerDisconnect(hostState);
        vi.mocked(loadMeetingPolicy).mockResolvedValue(null);
    }
});

it('scopes Poly snapshots and admission to the joined room and hides lobby data from attendees', async () => {
    const { sfuClient } = await import('../sfu-client.js');
    vi.stubEnv('POLY_BRIDGE_ENABLED', 'true');
    const host = socket(), guest = socket();
    const hostState: any = { authUser: { sub: 'host-user' } }, guestState: any = {};
    const meetingCode = `poly-${crypto.randomUUID().slice(0, 10)}`;
    try {
        expect((await rpc(guest, guestState, 'polySnapshot'))?.error?.code).toBe(-32000);
        await rpc(host, hostState, 'joinRoom', { meetingCode, displayName: 'Host' });
        await rpc(guest, guestState, 'joinRoom', { meetingCode, displayName: 'Guest' });
        await rpc(host, hostState, 'admitPeer', { targetPeerId: guestState.peerId });
        expect((await rpc(guest, guestState, 'polySnapshot', { roomId: 'other' }))?.result).toEqual({
            producers: [{ producerId: 'composite' }], roster: [{ callId: 'member' }], lobby: [],
        });
        expect(sfuClient.polySnapshot).toHaveBeenLastCalledWith(guestState.roomId);
        expect((await rpc(host, hostState, 'polySnapshot'))?.result.lobby).toEqual([{ callId: 'waiting' }]);
        expect((await rpc(guest, guestState, 'admitPeer', { targetPeerId: 'poly:waiting' }))?.error?.code).toBe(-32005);
        expect((await rpc(host, hostState, 'admitPeer', { targetPeerId: 'poly:waiting' }))?.result.admitted).toBe(true);
        expect(sfuClient.polyLobbyAction).toHaveBeenLastCalledWith(hostState.roomId, 'waiting', 'admit');
    } finally {
        await handlePeerDisconnect(guestState);
        await handlePeerDisconnect(hostState);
        vi.unstubAllEnvs();
    }
});

it('lets only the signed-in host of an interoperability meeting enable the room-device bridge', async () => {
    const { sfuClient } = await import('../sfu-client.js');
    vi.stubEnv('POLY_BRIDGE_ENABLED', 'true');
    const host = socket(), guest = socket();
    const hostState: any = { authUser: { sub: 'owner' } }, guestState: any = {};
    const meetingCode = `mcu-${crypto.randomUUID().slice(0, 10)}`;
    try {
        await rpc(host, hostState, 'joinRoom', { meetingCode, displayName: 'Host' });
        await rpc(guest, guestState, 'joinRoom', { meetingCode, displayName: 'Guest' });
        await rpc(host, hostState, 'admitPeer', { targetPeerId: guestState.peerId });
        expect((await rpc(guest, guestState, 'startPolyRoom'))?.error?.code).toBe(-32005);
        const room = roomManager.getRoom(hostState.roomId)!;
        room.settings.e2eeRequired = true;
        vi.mocked(sfuClient.startPolyRoom).mockClear();
        expect((await rpc(host, hostState, 'startPolyRoom'))?.error?.code).toBe(-32005);
        expect(sfuClient.startPolyRoom).not.toHaveBeenCalled();
        room.settings.e2eeRequired = false;
        expect((await rpc(host, hostState, 'startPolyRoom'))?.result).toEqual({ roomAlias: hostState.roomId });
        expect(sfuClient.startPolyRoom).toHaveBeenLastCalledWith(hostState.roomId);
        vi.mocked(sfuClient.startPolyRoom).mockRejectedValueOnce(new Error('internal endpoint'));
        expect((await rpc(host, hostState, 'startPolyRoom'))?.error?.message).toContain('could not start');
    } finally {
        await handlePeerDisconnect(guestState);
        await handlePeerDisconnect(hostState);
        vi.unstubAllEnvs();
    }
});

it('replaces a returning account and broadcasts the old tile leaving before the new one joins', async () => {
    const code = `rejoin-${crypto.randomUUID().slice(0, 10)}`;
    const host = socket(), oldSocket = socket(), newSocket = socket();
    const hostState: any = { authUser: { sub: 'owner' } };
    const oldState: any = { authUser: { sub: 'attendee' } };
    const newState: any = { authUser: { sub: 'attendee' } };
    await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
    const room = roomManager.getRoom(hostState.roomId)!;
    room.settings.maxParticipants = 2;
    await rpc(oldSocket, oldState, 'joinRoom', { meetingCode: code, displayName: 'Attendee' });
    const oldPeerId = oldState.peerId;
    host.send.mockClear();
    const result = await rpc(newSocket, newState, 'joinRoom', { meetingCode: code, displayName: 'Attendee' });
    expect(result?.result.existingPeers.map((peer: any) => peer.peerId)).toEqual([hostState.peerId]);
    expect(oldSocket.close).toHaveBeenCalledWith(4002, 'Rejoined from another connection');
    expect(sent(host).filter(m => ['peerLeft', 'newPeer'].includes(m.method)).map(m => [m.method, m.params.peerId]))
        .toEqual([['peerLeft', oldPeerId], ['newPeer', newState.peerId]]);
    await handlePeerDisconnect(oldState);
    expect(room.peers.size).toBe(2);
    expect(room.peers.has(newState.peerId)).toBe(true);
    expect(sent(host).filter(m => m.method === 'peerLeft')).toHaveLength(1);
    await handlePeerDisconnect(newState);
    await handlePeerDisconnect(hostState);
});

it('lets the host rejoin without transferring their role to someone else', async () => {
    const code = `rehost-${crypto.randomUUID().slice(0, 10)}`;
    const oldSocket = socket(), newSocket = socket(), attendee = socket();
    const oldState: any = { authUser: { sub: 'owner' } };
    const newState: any = { authUser: { sub: 'owner' } };
    const attendeeState: any = { authUser: { sub: 'attendee' } };
    await rpc(oldSocket, oldState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
    await rpc(attendee, attendeeState, 'joinRoom', { meetingCode: code, displayName: 'Attendee' });
    const result = await rpc(newSocket, newState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
    expect(result?.result.role).toBe('host');
    expect(roomManager.getRoom(newState.roomId)?.peers.get(attendeeState.peerId)?.role).toBe('member');
    expect(sent(attendee).some(m => m.method === 'hostTransferred')).toBe(false);
    await handlePeerDisconnect(oldState);
    await handlePeerDisconnect(attendeeState);
    await handlePeerDisconnect(newState);
});

it('lets an admitted guest rejoin with a rotated credential until removed', async () => {
    const meetingCode = `guest-rejoin-${crypto.randomUUID().slice(0, 10)}`;
    const host = socket(), first = socket(), second = socket(), replay = socket(), removed = socket();
    const hostState: any = { authUser: { sub: 'owner' } };
    const firstState: any = {}, secondState: any = {}, replayState: any = {}, removedState: any = {};
    const join = (ws: any, state: any, guestRejoinToken?: string) =>
        rpc(ws, state, 'joinRoom', { meetingCode, displayName: 'Guest', guestRejoinToken });
    try {
        await rpc(host, hostState, 'joinRoom', { meetingCode, displayName: 'Host' });
        expect((await join(first, firstState))?.result.status).toBe('waiting');
        await rpc(host, hostState, 'admitPeer', { targetPeerId: firstState.peerId });
        const token = sent(first).find(message => message.method === 'admitted')?.params.guestRejoinToken;
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(JSON.stringify(sent(host))).not.toContain(token);
        await handlePeerDisconnect(firstState);
        await rpc(host, hostState, 'updateSettings', { settings: { locked: true } });
        expect((await join(second, secondState, token))?.error?.message).toContain('locked');
        await rpc(host, hostState, 'updateSettings', { settings: { locked: false } });
        const rejoined = await join(second, secondState, token);
        expect(rejoined?.result.role).toBe('guest');
        const replacement = rejoined?.result.guestRejoinToken;
        expect(replacement).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(replacement).not.toBe(token);
        expect((await join(replay, replayState, token))?.result.status).toBe('waiting');
        await rpc(host, hostState, 'kickPeer', { targetPeerId: secondState.peerId });
        expect((await join(removed, removedState, replacement))?.result.status).toBe('waiting');
    } finally {
        for (const state of [firstState, secondState, replayState, removedState, hostState]) await handlePeerDisconnect(state);
    }
});

it('requires fresh admission after an account is removed and retracts disconnected guest requests', async () => {
    const code = `readmit-${crypto.randomUUID().slice(0, 10)}`;
    const host = socket(), attendee = socket(), back = socket(), guest = socket();
    const hostState: any = { authUser: { sub: 'owner' } };
    const attendeeState: any = { authUser: { sub: 'attendee' } };
    const backState: any = { authUser: { sub: 'attendee' } };
    const guestState: any = {};
    expect((await rpc(guest, {}, 'joinRoom', { meetingCode: code, displayName: 'Guest' }))?.error?.code).toBe(-32005);
    await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
    await rpc(attendee, attendeeState, 'joinRoom', { meetingCode: code, displayName: 'Attendee' });
    await rpc(host, hostState, 'kickPeer', { targetPeerId: attendeeState.peerId });
    expect((await rpc(back, backState, 'joinRoom', { meetingCode: code, displayName: 'Attendee' }))?.result.status).toBe('waiting');
    expect((await rpc(guest, guestState, 'joinRoom', { meetingCode: code, displayName: 'Guest' }))?.result.status).toBe('waiting');
    const guestPeerId = guestState.peerId;
    host.send.mockClear();
    await handlePeerDisconnect(guestState);
    expect(sent(host)).toContainEqual(expect.objectContaining({ method: 'waitingRoomUpdated', params: { peerId: guestPeerId, departed: true } }));
    expect(sent(host).some(m => m.method === 'peerLeft')).toBe(false);
    await handlePeerDisconnect(backState);
    await handlePeerDisconnect(attendeeState);
    await handlePeerDisconnect(hostState);
});

it.each(['direct', 'before host'])('checks the current password at registration for %s entry', async arrival => {
    const code = `password-${crypto.randomUUID().slice(0, 10)}`;
    const room = roomManager.getOrCreateRoom(code);
    room.ownerUserId = 'owner';
    room.settings.password = 'old';
    const host = socket(), attendee = socket();
    const hostState: any = { authUser: { sub: 'owner' } };
    const attendeeState: any = { authUser: { sub: 'attendee' } };
    const join = () => rpc(attendee, attendeeState, 'joinRoom', { meetingCode: code, displayName: 'Attendee', password: 'old' });
    if (arrival === 'before host') {
        expect((await join())?.result.status).toBe('waitingForHost');
        await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        await rpc(host, hostState, 'updateSettings', { settings: { password: 'new' } });
        await vi.waitFor(() => {
            expect(sent(attendee)).toContainEqual(expect.objectContaining({ method: 'rejected', params: { reason: 'Invalid meeting password' } }));
        });
    } else {
        await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
        let resume!: () => void;
        vi.mocked(sfuClient.getRtpCapabilities).mockImplementationOnce(() => new Promise(resolve => {
            resume = () => resolve({ rtpCapabilities: {} } as never);
        }));
        const joining = join();
        await vi.waitFor(() => expect(resume).toBeTypeOf('function'));
        await rpc(host, hostState, 'updateSettings', { settings: { password: 'new' } });
        resume();
        expect((await joining)?.error?.message).toBe('Invalid meeting password');
    }
    expect(room.peers.size).toBe(1);
    await handlePeerDisconnect(attendeeState);
    await handlePeerDisconnect(hostState);
});

it('isolates two meetings opened by the same signed-in account', async () => {
    const tabs = [socket(), socket()];
    const states = tabs.map(() => ({ authUser: { sub: 'owner' } } as any));
    const codes = tabs.map(() => crypto.randomUUID().slice(0, 12));
    for (const [index, tab] of tabs.entries()) {
        await rpc(tab, states[index], 'joinRoom', { meetingCode: codes[index], displayName: 'Owner' });
    }
    await rpc(tabs[0], states[0], 'updateSettings', { settings: { locked: true } });
    expect(roomManager.getRoom(states[0].roomId)?.settings.locked).toBe(true);
    expect(roomManager.getRoom(states[1].roomId)?.settings.locked).toBe(false);
    await handlePeerDisconnect(states[0]);
    expect(roomManager.getRoom(states[1].roomId)?.peers.has(states[1].peerId)).toBe(true);
    await handlePeerDisconnect(states[1]);
});

it('removes the previous session from its breakout when the same account rejoins the main meeting', async () => {
    const code = `breakout-rejoin-${crypto.randomUUID().slice(0, 10)}`;
    const host = socket(), attendee = socket(), back = socket();
    const hostState: any = { authUser: { sub: 'owner' } };
    const attendeeState: any = { authUser: { sub: 'attendee' } };
    const backState: any = { authUser: { sub: 'attendee' } };
    await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
    await rpc(attendee, attendeeState, 'joinRoom', { meetingCode: code, displayName: 'Attendee' });
    const { roomId: breakoutRoomId } = (await rpc(host, hostState, 'createBreakoutRoom', { name: 'Breakout' }))!.result.rooms[0];
    const oldId = attendeeState.peerId;
    await rpc(host, hostState, 'assignBreakoutParticipants', { breakoutRoomId, peerIds: [oldId] });
    await rpc(host, hostState, 'openBreakoutRooms');
    expect((await rpc(attendee, attendeeState, 'joinBreakoutRoom', { breakoutRoomId }))?.result.roomId).toBe(breakoutRoomId);
    const result = await rpc(back, backState, 'joinRoom', { meetingCode: code, displayName: 'Attendee' });
    expect(result?.result.roomId).toBe(hostState.roomId);
    expect(roomManager.getRoom(breakoutRoomId)?.peers.has(oldId)).toBe(false);
    expect(attendee.close).toHaveBeenCalledWith(4002, 'Rejoined from another connection');
    await handlePeerDisconnect(attendeeState);
    expect(roomManager.getRoom(hostState.roomId)?.breakoutParticipants?.has(oldId)).toBe(false);
    expect(roomManager.getRoom(hostState.roomId)?.peers.has(backState.peerId)).toBe(true);
    await handlePeerDisconnect(backState);
    await handlePeerDisconnect(hostState);
});

it('keeps transcript saving active when a sole host reconnects', async () => {
    const code = `transcript-rejoin-${crypto.randomUUID().slice(0, 10)}`;
    const host = socket(), back = socket();
    const hostState: any = { authUser: { sub: 'owner' } };
    const backState: any = { authUser: { sub: 'owner' } };
    await rpc(host, hostState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
    expect((await rpc(host, hostState, 'setTranscriptSaving', { enabled: true }))?.result.saving).toBe(true);
    await rpc(back, backState, 'joinRoom', { meetingCode: code, displayName: 'Host' });
    await handlePeerDisconnect(hostState);
    expect((await rpc(back, backState, 'getTranscript'))?.result.saving).toBe(true);
    await handlePeerDisconnect(backState);
});

it('requires a valid private schedule invitation and grants host controls only to the issuing account', async () => {
    const meetingCode = 'QS-S-AABBCCDDEEFF001122334455';
    const inviteToken = meetingInvitation.createSessionMeetingInvite(meetingCode, {
        hostId: 'owner', expiresAt: Date.now() + 60_000, meetingKind: 'team', e2eeRequired: false, maxParticipants: 4,
    });
    const host = socket(), guest = socket(), outsider = socket();
    const hostState: any = { authUser: { sub: 'owner' } };
    const guestState: any = {};
    const adminInvitee: any = { authUser: { sub: 'admin', role: 'admin' } };
    const join = (ws: any, state: any, token?: string) => rpc(ws, state, 'joinRoom', { meetingCode, displayName: 'Attendee', inviteToken: token });
    expect((await join(outsider, adminInvitee))?.error?.message).toContain('invitation');
    expect((await join(guest, guestState, inviteToken + 'bad'))?.error?.message).toContain('invitation');
    expect(roomManager.getRoomByCode(meetingCode)).toBeUndefined();
    expect((await rpc(guest, guestState, 'joinRoom', {
        meetingCode: meetingCode.toLowerCase(), displayName: 'Guest', inviteToken,
    }))?.result.status).toBe('waitingForHost');
    expect((await join(outsider, adminInvitee, inviteToken))?.result.status).toBe('waitingForHost');
    const hosted = await join(host, hostState, inviteToken);
    expect(hosted?.result).toMatchObject({ role: 'host', inviteToken, settings: { meetingKind: 'team', maxParticipants: 4 } });
    await tick();
    expect(sent(outsider).find(msg => msg.method === 'admitted')?.params.role).toBe('member');
    expect(sent(guest).find(msg => msg.method === 'admitted')).toBeUndefined();
    expect((await rpc(host, hostState, 'admitPeer', { targetPeerId: guestState.peerId }))?.result.admitted).toBe(true);
    expect(sent(guest).find(msg => msg.method === 'admitted')?.params.role).toBe('guest');
    expect(meetingInvitation.verifySessionMeetingInvite(meetingCode, inviteToken, Date.now() + 120_000)).toBeNull();
    expect(meetingInvitation.verifySessionMeetingInvite('QS-S-00112233445566778899AABB', inviteToken)).toBeNull();
    await handlePeerDisconnect(guestState);
    await handlePeerDisconnect(adminInvitee);
    await handlePeerDisconnect(hostState);
});

it('separates a guest host credential from the public invitation and preserves host controls on rejoin', async () => {
    const meetingCode = 'QS-S-112233445566778899AABBCC';
    const inviteToken = meetingInvitation.createSessionMeetingInvite(meetingCode, {
        hostId: `guest:${meetingCode}`, expiresAt: Date.now() + 60_000, meetingKind: 'team', e2eeRequired: false, maxParticipants: 2,
    });
    const guestHostToken = meetingInvitation.createGuestHostToken(meetingCode);
    const host = socket(), guest = socket(), back = socket();
    const hostState: any = {}, guestState: any = {}, backState: any = {};
    const join = (ws: any, state: any, hostToken?: string) => rpc(ws, state, 'joinRoom', { meetingCode, displayName: 'Guest', inviteToken, guestHostToken: hostToken });
    expect((await join(guest, guestState, 'A'.repeat(43)))?.result.status).toBe('waitingForHost');
    expect((await join(host, hostState, guestHostToken))?.result).toMatchObject({ role: 'host', userId: null });
    await tick();
    expect((await rpc(guest, guestState, 'admitPeer', { targetPeerId: guestState.peerId }))?.error).toBeDefined();
    expect((await rpc(host, hostState, 'admitPeer', { targetPeerId: guestState.peerId }))?.result.admitted).toBe(true);
    expect((await rpc(host, hostState, 'updateSettings', { settings: { allowScreenShare: false } }))?.result.updated).toBe(true);
    const screen = { kind: 'video', appData: { source: 'screen' } };
    expect((await rpc(host, hostState, 'produce', screen))?.result?.producerId).toBe('test-producer');
    expect((await rpc(guest, guestState, 'produce', screen))?.error?.code).toBe(-32004);
    expect((await join(back, backState, guestHostToken))?.result.role).toBe('host');
    expect(host.close).toHaveBeenCalledWith(4002, expect.any(String));
    expect(roomManager.getRoom(backState.roomId)?.peers.size).toBe(2);
    await handlePeerDisconnect(hostState);
    await handlePeerDisconnect(guestState);
    await handlePeerDisconnect(backState);
});

it('does not allow guest-hosted invitations in the intranet deployment', async () => {
    const meetingCode = 'QS-S-2233445566778899AABBCCDD';
    const inviteToken = meetingInvitation.createSessionMeetingInvite(meetingCode, {
        hostId: `guest:${meetingCode}`, expiresAt: Date.now() + 60_000, meetingKind: 'team', e2eeRequired: false, maxParticipants: 2,
    });
    vi.stubEnv('QSVC_DEPLOYMENT', 'onprem');
    try {
        const result = await rpc(socket(), { authUser: { sub: 'member' } }, 'joinRoom', {
            meetingCode, displayName: 'Member', inviteToken, guestHostToken: meetingInvitation.createGuestHostToken(meetingCode),
        });
        expect(result?.error?.message).toContain('unavailable in this workspace');
        expect(roomManager.getRoomByCode(meetingCode)).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
});

it('rejects the code and the original invitation after a session meeting ends', async () => {
    const meetingCode = 'QS-S-C0FFEE112233445566778899';
    const owner = { authUser: { sub: 'owner' } };
    const inviteToken = meetingInvitation.createSessionMeetingInvite(meetingCode, {
        hostId: 'owner', expiresAt: Date.now() + 60_000, meetingKind: 'team', e2eeRequired: false, maxParticipants: 5,
    });
    const host = socket();
    const params = { meetingCode, displayName: 'Owner' };
    expect((await rpc(host, owner, 'joinRoom', { ...params, inviteToken }))?.result.role).toBe('host');
    expect((await rpc(host, owner, 'endMeeting'))?.result.ended).toBe(true);
    expect((await rpc(socket(), {}, 'joinRoom', { ...params, meetingCode: meetingCode.toLowerCase() }))?.error?.message).toContain('has ended');
    expect((await rpc(socket(), { authUser: { sub: 'owner' } }, 'joinRoom', { ...params, inviteToken }))?.error?.message).toContain('has ended');
    await handlePeerDisconnect(owner);
});

it('rejects a persisted ended meeting code before creating a signaling room', async () => {
    const meetingCode = 'ENDED-POLICY-TEST';
    vi.mocked(loadMeetingPolicy).mockResolvedValueOnce({ hostId: 'owner', status: 'ended', settings: {} } as any);
    expect((await rpc(socket(), { authUser: { sub: 'owner' } }, 'joinRoom', { meetingCode, displayName: 'Owner' }))?.error?.code).toBe(-32004);
    expect(roomManager.getRoomByCode(meetingCode)).toBeUndefined();
});

it('keeps assistant, summaries and minutes unavailable to an admitted host', async () => {
    const ws = socket();
    const state: any = { authUser: { sub: crypto.randomUUID(), role: 'admin' } };
    await rpc(ws, state, 'joinRoom', { meetingCode: crypto.randomUUID().slice(0, 12), displayName: 'Host' });
    for (const method of ['askMeetingAssistant', 'liveSummaryState', 'startLiveSummary', 'stopLiveSummary', 'generateMeetingSummary', 'generateMinutes']) {
        expect((await rpc(ws, state, method, {}))?.error?.code).toBe(-32601);
    }
    expect(askOpenRouter).not.toHaveBeenCalled();
    expect((await rpc(ws, state, 'getTranscript', {}))?.result).toEqual({ saving: false, entries: [] });
    await handlePeerDisconnect(state);
});

it('applies the configured ceiling through signed invitation admission and live room settings', async () => {
    const meetingCode = 'QS-S-FFAABBCCDDEE001122334455';
    const inviteToken = meetingInvitation.createSessionMeetingInvite(meetingCode, {
        hostId: 'owner', expiresAt: Date.now() + 60_000, meetingKind: 'team', e2eeRequired: true, maxParticipants: 1500,
    });
    const connection: any = { authUser: { sub: 'owner' } };
    const host = socket();
    vi.stubEnv('QSVC_MAX_MEETING_PARTICIPANTS', '1500');
    try {
        expect((await rpc(host, connection, 'joinRoom', { meetingCode, displayName: 'Host', inviteToken }))?.result.settings.maxParticipants).toBe(1500);
        const result = await rpc(host, connection, 'updateSettings', { settings: { maxParticipants: 1501 } });
        expect(result?.error).toBeDefined();
        expect(roomManager.getRoomByCode(meetingCode)?.settings.maxParticipants).toBe(1500);
    } finally {
        await handlePeerDisconnect(connection);
        vi.unstubAllEnvs();
    }
});

it('lets previously admitted members and lingering reconnecting guests rejoin a locked or full room without re-knocking', async () => {
    const meetingCode = `resilient-${crypto.randomUUID().slice(0, 10)}`;
    const hostWs = socket(), memberWs = socket(), memberRejoinWs = socket(), outsiderWs = socket();
    const guestWs = socket(), guestFastRejoinWs = socket();
    const hostState: any = { authUser: { sub: 'owner' } };
    const memberState: any = { authUser: { sub: 'admitted-member' } };
    const memberRejoinState: any = { authUser: { sub: 'admitted-member' } };
    const outsiderState: any = { authUser: { sub: 'stranger-member' } };
    const guestState: any = {};
    const guestFastRejoinState: any = {};

    try {
        await rpc(hostWs, hostState, 'joinRoom', { meetingCode, displayName: 'Host' });
        await rpc(memberWs, memberState, 'joinRoom', { meetingCode, displayName: 'Member' });
        await rpc(guestWs, guestState, 'joinRoom', { meetingCode, displayName: 'Guest' });
        // Ping works both while waiting and once active.
        expect((await rpc(guestWs, guestState, 'ping', {}))?.result.ok).toBe(true);

        await rpc(hostWs, hostState, 'admitPeer', { targetPeerId: guestState.peerId });
        const guestToken = sent(guestWs).find(m => m.method === 'admitted')?.params.guestRejoinToken;
        expect(guestToken).toBeTypeOf('string');

        // Fill capacity to 3 and lock the meeting.
        await rpc(hostWs, hostState, 'updateSettings', { settings: { locked: true, maxParticipants: 3 } });

        // Brand-new signed-in outsider cannot bypass the lock.
        expect((await rpc(outsiderWs, outsiderState, 'joinRoom', { meetingCode, displayName: 'Stranger' }))?.error?.message).toContain('locked');

        // Previously admitted signed-in member drops cleanly and can still rejoin while locked.
        await handlePeerDisconnect(memberState);
        const memberBack = await rpc(memberRejoinWs, memberRejoinState, 'joinRoom', { meetingCode, displayName: 'Member' });
        expect(memberBack?.error).toBeUndefined();
        expect(memberBack?.result.peerId).toBe(memberRejoinState.peerId);

        // Live guest switches networks fast while their old socket still lingers in a full locked room.
        const guestBack = await rpc(guestFastRejoinWs, guestFastRejoinState, 'joinRoom', {
            meetingCode, displayName: 'Guest', guestRejoinToken: guestToken,
        });
        expect(guestBack?.error).toBeUndefined();
        expect(guestBack?.result.status).toBeUndefined();
        expect(guestBack?.result.role).toBe('guest');
        expect(guestBack?.result.guestRejoinToken).not.toBe(guestToken);
        expect(guestWs.close).toHaveBeenCalledWith(4002, 'Rejoined from another connection');
    } finally {
        for (const state of [guestFastRejoinState, guestState, outsiderState, memberRejoinState, memberState, hostState]) {
            await handlePeerDisconnect(state);
        }
    }
});

it('admits only verified participant invitations to the on-prem lobby and fails closed', async () => {
    vi.stubEnv('QSVC_DEPLOYMENT', 'onprem');
    const meetingCode = 'QS-GUEST-TEST';
    const room = roomManager.getOrCreateRoom(meetingCode);
    room.ownerUserId = 'owner';
    const params = { meetingCode, displayName: 'Guest' };
    try {
        expect((await rpc(socket(), {}, 'joinRoom', params))?.error?.code).toBe(-32005);
        const link = { ...params, guestToken: 'G'.repeat(32) };
        for (const response of [null, { valid: false }, { valid: true, isGuest: false }] as const) {
            vi.mocked(verifySignalingAccess).mockResolvedValueOnce(response);
            expect((await rpc(socket(), {}, 'joinRoom', link))?.error?.code).toBe(-32005);
        }
        expect(room.waitingRoom.size).toBe(0);
        vi.mocked(verifySignalingAccess).mockResolvedValueOnce({ valid: true, isGuest: true, isInvited: true, role: 'participant' });
        const state = {};
        await rpc(socket(), state, 'joinRoom', link);
        expect(room.waitingRoom.size).toBe(1);
        expect(room.peers.size).toBe(0);
        await handlePeerDisconnect(state);
    } finally { vi.unstubAllEnvs(); }
});
