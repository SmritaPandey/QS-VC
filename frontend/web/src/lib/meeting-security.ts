import type { MeetingKind } from '../components/MeetingSetupDialog';

export type MeetingSecurityMode = 'strict_e2ee' | 'service_enabled';

export interface SecurityModeDetails {
    mode: MeetingSecurityMode;
    e2eeRequired: boolean;
    label: string;
    shortLabel: string;
    summary: string;
    cryptoSuite: string;
    recordingSummary: string;
    broadcastAndBridgeSummary: string;
}

const MODE_DETAILS: Record<MeetingSecurityMode, SecurityModeDetails> = {
    strict_e2ee: {
        mode: 'strict_e2ee',
        e2eeRequired: true,
        label: 'Strict PQC E2EE',
        shortLabel: 'Strict E2EE',
        summary: 'Media frames, chat, notes, whiteboard, Q&A and polls are encrypted end-to-end. The media server sees ciphertext only.',
        cryptoSuite: 'ML-KEM-1024 + ML-DSA-87 · AES-256-GCM frames · automatic rekey on departure',
        recordingSummary: 'Record to this device (local)',
        broadcastAndBridgeSummary: 'Cloud recording, live broadcast and room bridges require switching mode',
    },
    service_enabled: {
        mode: 'service_enabled',
        e2eeRequired: false,
        label: 'Service-enabled (Standard encryption)',
        shortLabel: 'Service-enabled',
        summary: 'Transport-encrypted (TLS 1.3 + DTLS-SRTP) so authorized server services can join to record, broadcast, bridge room devices, or transcribe.',
        cryptoSuite: 'TLS 1.3 (X25519MLKEM768 when negotiated) + DTLS-SRTP transport encryption',
        recordingSummary: 'Cloud storage or local device recording',
        broadcastAndBridgeSummary: 'Enables YouTube/Facebook RTMPS broadcast, shared whiteboard & Polycom/SIP bridges',
    },
};

/**
 * Sensible defaults per meeting format:
 * - Instant, team & conference default to strict PQC E2EE.
 * - Town halls & webinars default to service-enabled so broadcast, cloud recording & large-scale captions work immediately.
 */
export function defaultSecurityMode(kind: MeetingKind): MeetingSecurityMode {
    return kind === 'town_hall' || kind === 'webinar' ? 'service_enabled' : 'strict_e2ee';
}

export function securityModeFromE2EE(e2eeRequired: boolean): MeetingSecurityMode {
    return e2eeRequired ? 'strict_e2ee' : 'service_enabled';
}

export function e2eeRequiredForMode(mode: MeetingSecurityMode): boolean {
    return mode === 'strict_e2ee';
}

export function describeSecurityMode(mode: MeetingSecurityMode): SecurityModeDetails {
    return MODE_DETAILS[mode];
}

export function e2eeDisableReasonLabel(reason?: string): string {
    switch (reason) {
        case 'broadcast': return ' to start live broadcasting';
        case 'cloud-recording': return ' to enable cloud recording';
        case 'room-bridge': return ' to connect room devices';
        default: return '';
    }
}
