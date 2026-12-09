import { MAX_CONFIGURED_MEETING_PARTICIPANTS } from '../../../shared/meeting-capacity.cjs';
import { serviceSecret } from '../../../shared/service-secrets.cjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
const policySchema = z.object({ hostId: z.string().nullable(), tenantId: z.string().nullable().optional(), status: z.string(), settings: z.object({
    maxParticipants: z.number().int().min(1).max(MAX_CONFIGURED_MEETING_PARTICIPANTS).optional(), waitingRoomEnabled: z.boolean().optional(), locked: z.boolean().optional(), password: z.string().nullable().optional(), muteOnEntry: z.boolean().optional(), allowScreenShare: z.boolean().optional(), allowFileShare: z.boolean().optional(), allowChat: z.boolean().optional(), allowRecording: z.boolean().optional(),
    webinar: z.boolean().optional(), meetingKind: z.enum(['instant', 'conference', 'team', 'town_hall', 'webinar']).optional(), waitingRoom: z.boolean().optional(), chatEnabled: z.boolean().optional(), screenShareEnabled: z.boolean().optional(), recording_allowed: z.boolean().optional(), e2eeRequired: z.boolean().optional(),
}) });
export async function loadMeetingPolicy(code: string, allowCancelled = false) {
    const base = process.env.MEETING_INTERNAL_URL || 'http://localhost:4003';
    const token = jwt.sign({}, serviceSecret('MEETING_POLICY_SECRET'), { audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', expiresIn: 30 });
    const response = await fetch(`${base}/api/internal/meetings/${encodeURIComponent(code)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('Meeting access could not be verified. Please retry.');
    const policy = policySchema.parse(await response.json());
    if (policy.status === 'cancelled' && !allowCancelled) throw new Error('This meeting was cancelled.');
    const { waitingRoom, chatEnabled, screenShareEnabled, recording_allowed, e2eeRequired, ...settings } = policy.settings;
    return { ...policy, settings: {
        ...settings,
        ...(typeof e2eeRequired === 'boolean' ? { e2eeRequired } : {}),
        meetingKind: settings.meetingKind ?? (settings.webinar ? 'town_hall' : 'conference'),
        waitingRoomEnabled: true,
        allowChat: settings.allowChat ?? chatEnabled ?? true,
        allowScreenShare: settings.allowScreenShare ?? screenShareEnabled ?? true,
        allowRecording: settings.allowRecording ?? recording_allowed ?? true,
    } };
}

/** Tell the meeting service the host started or ended the meeting (best effort; never blocks the call). */
export async function reportMeetingStatus(code: string, status: 'active' | 'ended'): Promise<void> {
    const base = process.env.MEETING_INTERNAL_URL || 'http://localhost:4003';
    const token = jwt.sign({}, serviceSecret('MEETING_POLICY_SECRET'), { audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', expiresIn: 30 });
    try {
        const response = await fetch(`${base}/api/internal/meetings/${encodeURIComponent(code)}/status`, {
            method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ status }), signal: AbortSignal.timeout(4000),
        });
        if (status === 'ended' && (!response.ok || (await response.json() as { updated?: boolean }).updated !== true)) {
            throw new Error('Meeting end was not confirmed.');
        }
    } catch {
        if (status === 'ended') throw new Error('The meeting end could not be saved. Try again.');
    }
}

/** Sync host in-meeting E2EE-off transition to PostgreSQL so recording/live streaming see current settings. */
export async function reportMeetingE2EEDisabled(code: string): Promise<void> {
    const base = process.env.MEETING_INTERNAL_URL || 'http://localhost:4003';
    const token = jwt.sign({}, serviceSecret('MEETING_POLICY_SECRET'), { audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', expiresIn: 30 });
    try {
        await fetch(`${base}/api/internal/meetings/${encodeURIComponent(code)}/e2ee`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ required: false }),
            signal: AbortSignal.timeout(4000),
        });
    } catch {
        // Best-effort sync for persisted meetings; instant rooms continue without failing.
    }
}

export type MeetingSecurityAuditEvent =
    | 'e2ee_disabled'
    | 'live_stream_started'
    | 'live_stream_stopped'
    | 'cloud_recording_started'
    | 'cloud_recording_stopped'
    | 'room_bridge_enabled'
    | 'server_asr_started';

/** Best-effort durable audit entry when meeting encryption relaxes or a server media service joins. */
export async function reportMeetingSecurityEvent(
    code: string,
    payload: { actorUserId?: string; eventType: MeetingSecurityAuditEvent; details?: Record<string, unknown> },
): Promise<void> {
    const base = process.env.MEETING_INTERNAL_URL || 'http://localhost:4003';
    const token = jwt.sign({}, serviceSecret('MEETING_POLICY_SECRET'), { audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', expiresIn: 30 });
    try {
        await fetch(`${base}/api/internal/meetings/${encodeURIComponent(code)}/security-audit`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(4000),
        });
    } catch {
        // Never interrupt an active room if audit persistence is temporarily unreachable.
    }
}

/** Dashboard controls must confirm the persisted tenant/owner and save the terminal state. */
export async function endHostedMeetingStatus(code: string, hostId: string, tenantId: string, action: 'end' | 'cancel' = 'end'): Promise<void> {
    const base = process.env.MEETING_INTERNAL_URL || 'http://localhost:4003';
    const token = jwt.sign({}, serviceSecret('MEETING_POLICY_SECRET'), { audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', expiresIn: 30 });
    const response = await fetch(`${base}/api/internal/meetings/${encodeURIComponent(code)}/end`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostId, tenantId, action }), signal: AbortSignal.timeout(4000),
    });
    if (!response.ok || (await response.json() as { updated?: boolean }).updated !== true) {
        throw new Error('The meeting change could not be confirmed. Refresh its status or try again.');
    }
}

export interface SignalingAccessResult {
    valid: boolean;
    isGuest?: boolean;
    isInvited?: boolean;
    isExternal?: boolean;
    email?: string;
    role?: 'host' | 'co-host' | 'member' | 'guest' | 'participant';
}

/** Check guest token or member invitation status with the meeting service */
export async function verifySignalingAccess(
    code: string,
    opts: { userId?: string; userEmail?: string; userTenantId?: string; guestToken?: string; inviteToken?: string; inviteAccess?: string }
): Promise<SignalingAccessResult | null> {
    const base = process.env.MEETING_INTERNAL_URL || 'http://localhost:4003';
    const token = jwt.sign({}, serviceSecret('MEETING_POLICY_SECRET'), {
        audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', expiresIn: 30,
    });
    try {
        const response = await fetch(`${base}/api/internal/meetings/${encodeURIComponent(code)}/verify-access`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(opts),
            signal: AbortSignal.timeout(4000),
        });
        if (!response.ok) return null;
        return (await response.json()) as SignalingAccessResult;
    } catch {
        return null;
    }
}
