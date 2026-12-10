const { createHmac, timingSafeEqual } = require('node:crypto');

const { MAX_CONFIGURED_MEETING_PARTICIPANTS } = require('./meeting-capacity.cjs');
const { serviceSecret } = require('./service-secrets.cjs');

function invitationSecret(secret) { return secret || serviceSecret('INVITATION_SECRET'); }

function createMeetingInviteToken(meetingCode, secret) {
    return createHmac('sha256', invitationSecret(secret))
        .update(`qsvc:meeting-invite:${String(meetingCode).toUpperCase()}`)
        .digest('base64url');
}

function verifyMeetingInviteToken(meetingCode, token, secret) {
    if (typeof token !== 'string') return false;
    const expected = Buffer.from(createMeetingInviteToken(meetingCode, secret));
    const actual = Buffer.from(token);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function isSessionMeetingCode(meetingCode) {
    return /^QS-S-[0-9A-F]{24}$/i.test(meetingCode);
}

function sessionSignature(meetingCode, payload, secret) {
    return createHmac('sha256', invitationSecret(secret))
        .update(`qsvc:session-schedule:${meetingCode.toUpperCase()}:${payload}`)
        .digest('base64url');
}

function createSessionMeetingInvite(meetingCode, claims, secret) {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${sessionSignature(meetingCode, payload, secret)}`;
}

function verifySessionMeetingInvite(meetingCode, token, now = Date.now(), secret) {
    if (!isSessionMeetingCode(meetingCode) || typeof token !== 'string' || token.length > 512) return null;
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    const actual = Buffer.from(signature);
    const expected = Buffer.from(sessionSignature(meetingCode, payload, secret));
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

    try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (typeof claims.hostId !== 'string' || !claims.hostId || !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= now ||
            !['instant', 'conference', 'team', 'town_hall', 'webinar'].includes(claims.meetingKind) || typeof claims.e2eeRequired !== 'boolean' ||
            !Number.isInteger(claims.maxParticipants) || claims.maxParticipants < 2 || claims.maxParticipants > MAX_CONFIGURED_MEETING_PARTICIPANTS) return null;
        return claims;
    } catch {
        return null;
    }
}

function createGuestHostToken(meetingCode) {
    return createHmac('sha256', invitationSecret())
        .update(`qsvc:guest-host:${meetingCode.toUpperCase()}`)
        .digest('base64url');
}

function verifyGuestHostToken(meetingCode, token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    return timingSafeEqual(Buffer.from(token), Buffer.from(createGuestHostToken(meetingCode)));
}

function rosterSignature(meetingCode, peerB64, expStr, secret) {
    return createHmac('sha256', invitationSecret(secret))
        .update(`qsvc:meeting-roster:${String(meetingCode).toUpperCase()}:${peerB64}:${expStr}`)
        .digest('base64url');
}

function createMeetingRosterToken(meetingCode, peerId, ttlMs = 12 * 3600_000, secret) {
    const peerB64 = Buffer.from(String(peerId), 'utf8').toString('base64url');
    const expStr = String(Date.now() + ttlMs);
    const sig = rosterSignature(meetingCode, peerB64, expStr, secret);
    return `${peerB64}.${expStr}.${sig}`;
}

function verifyMeetingRosterToken(meetingCode, token, now = Date.now(), secret) {
    if (typeof token !== 'string' || token.length > 512) return false;
    const [peerB64, expStr, sig, extra] = token.split('.');
    if (!peerB64 || !expStr || !sig || extra !== undefined) return false;
    const exp = Number(expStr);
    if (!Number.isSafeInteger(exp) || exp <= now) return false;
    const actual = Buffer.from(sig);
    const expected = Buffer.from(rosterSignature(meetingCode, peerB64, expStr, secret));
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function unsubscribeSignature(emailB64, secret) {
    return createHmac('sha256', invitationSecret(secret))
        .update(`qsvc:ext-unsubscribe:${emailB64}`)
        .digest('base64url');
}

function createExternalUnsubscribeToken(email, secret) {
    const clean = String(email || '').trim().toLowerCase();
    const emailB64 = Buffer.from(clean, 'utf8').toString('base64url');
    return `${emailB64}.${unsubscribeSignature(emailB64, secret)}`;
}

function verifyExternalUnsubscribeToken(token, secret) {
    if (typeof token !== 'string' || token.length > 512) return null;
    const [emailB64, sig, extra] = token.split('.');
    if (!emailB64 || !sig || extra !== undefined) return null;
    const actual = Buffer.from(sig);
    const expected = Buffer.from(unsubscribeSignature(emailB64, secret));
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    try {
        const email = Buffer.from(emailB64, 'base64url').toString('utf8').trim().toLowerCase();
        return /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(email) ? email : null;
    } catch {
        return null;
    }
}

module.exports = {
    createMeetingInviteToken,
    verifyMeetingInviteToken,
    isSessionMeetingCode,
    createSessionMeetingInvite,
    verifySessionMeetingInvite,
    createGuestHostToken,
    verifyGuestHostToken,
    createMeetingRosterToken,
    verifyMeetingRosterToken,
    createExternalUnsubscribeToken,
    verifyExternalUnsubscribeToken,
};
