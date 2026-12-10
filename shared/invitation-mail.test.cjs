const assert = require('node:assert/strict');
const { test } = require('node:test');
const nodemailer = require('nodemailer');
const {
    sendInvitation,
    sendSmtpMail,
    sendTransactionalMail,
    sendMeetingInvitationEmail,
    sendWebinarEmail,
    buildMeetingIcs,
} = require('./invitation-mail.cjs');
const {
    createExternalUnsubscribeToken,
    verifyExternalUnsubscribeToken,
} = require('./meeting-invitation.cjs');

test('invitation SMTP uses TLS and a trusted QS-VC URL, and reports relay rejection', async t => {
    const sendMail = t.mock.fn(async () => ({ accepted: ['person@example.test'] }));
    const createTransport = t.mock.method(nodemailer, 'createTransport', () => ({ sendMail }));
    const message = { to: 'person@example.test', kind: 'meeting', path: '/meeting/TEST/preview' };
    const env = { QSVC_INVITATION_EMAIL_ENABLED: 'true', WEB_URL: 'https://qsvcmeet.com',
        QSVC_SMTP_USER: 'support@neurqai.com', QSVC_SMTP_PASSWORD: 'synthetic-password' };
    assert.equal(await sendInvitation(message, { ...env, QSVC_DEPLOYMENT: 'onprem' }), 'disabled');
    assert.equal(await sendInvitation({ ...message, path: '//untrusted.example' }, env), 'failed');
    assert.equal(await sendInvitation({ ...message, to: 'a@example.test,b@example.test' }, env), 'failed');
    assert.equal(createTransport.mock.callCount(), 0);
    assert.equal(await sendInvitation(message, env), 'sent');
    const [options] = createTransport.mock.calls[0].arguments;
    assert.equal(options.host, 'smtp.hostinger.com');
    assert.equal(options.port, 465);
    assert.equal(options.secure, true);
    const [email] = sendMail.mock.calls[0].arguments;
    assert.equal(email.from.address, 'support@neurqai.com');
    assert.match(email.text, /https:\/\/qsvcmeet.com\/meeting\/TEST\/preview/);
    sendMail.mock.mockImplementation(async () => { throw new Error('Relay unavailable'); });
    assert.equal(await sendInvitation(message, env), 'failed');
});

test('sendSmtpMail, sendMeetingInvitationEmail [EXT], and sendWebinarEmail work across SMTP ports and escape HTML', async t => {
    const sent = [];
    const transportConfigs = [];
    t.mock.method(nodemailer, 'createTransport', options => {
        transportConfigs.push(options);
        return {
            sendMail: async msg => {
                sent.push(msg);
                return { accepted: [msg.to] };
            },
        };
    });

    const smtpEnv = {
        QSVC_SMTP_ENABLED: 'true',
        QSVC_SMTP_HOST: 'smtp.example.internal',
        QSVC_SMTP_PORT: '587',
        QSVC_SMTP_USER: 'ics-mailer@qsvc.test',
        QSVC_SMTP_PASSWORD: 'app-password',
        QSVC_SMTP_FROM: 'noreply@qsvc.test',
        WEB_URL: 'http://localhost:5173',
        NODE_ENV: 'development',
    };

    const status = await sendMeetingInvitationEmail({
        to: 'partner@external.org',
        path: '/meeting/ABC-123/preview?invite=tok',
        title: 'Q3 Roadmap <script>alert(1)</script>',
        meetingCode: 'ABC-123',
        inviterName: 'Ayush',
        role: 'participant',
        isExternal: true,
    }, smtpEnv);
    assert.equal(status, 'sent');
    assert.equal(transportConfigs[0].host, 'smtp.example.internal');
    assert.equal(transportConfigs[0].port, 587);
    assert.equal(transportConfigs[0].secure, false);
    assert.equal(sent[0].from.address, 'noreply@qsvc.test');
    assert.match(sent[0].subject, /^\[EXT\] Invitation: Q3 Roadmap/);
    assert.ok(!sent[0].html.includes('<script>'));
    assert.ok(sent[0].html.includes('EXT · External'));
    assert.match(sent[0].text, /http:\/\/localhost:5173\/meeting\/ABC-123\/preview\?invite=tok/);

    const webinarStatus = await sendWebinarEmail({
        to: 'attendee@external.org',
        type: 'approved',
        webinarTitle: 'PQC Architecture',
        meetingCode: 'WEB-999',
        name: 'Priya',
        statusPath: '/webinar/pub-1',
    }, smtpEnv);
    assert.equal(webinarStatus, 'sent');
    assert.match(sent[1].subject, /Confirmed: PQC Architecture/);
    assert.equal(await sendSmtpMail({ to: 'bad@a,b@c', subject: 'Hi', text: 'Test' }, smtpEnv), 'failed');

    const originalFetch = global.fetch;
    const fetchCalls = [];
    global.fetch = async (url, init) => {
        fetchCalls.push({ url, init });
        return new Response('{}', { status: 200 });
    };
    try {
        const resendStatus = await sendTransactionalMail({
            to: 'fallback@example.com',
            subject: 'Verify OTP',
            text: '123456',
        }, {
            QSVC_EMAIL_API_KEY: 're_test_123',
            QSVC_EMAIL_FROM: 'verify@qsvc.test',
        });
        assert.equal(resendStatus, 'sent');
        assert.equal(fetchCalls[0].url, 'https://api.resend.com/emails');
    } finally {
        global.fetch = originalFetch;
    }
});

test('ICS attachment, stable UID/SEQUENCE, instant skip, and external unsubscribe headers', async t => {
    const sent = [];
    t.mock.method(nodemailer, 'createTransport', () => ({
        sendMail: async msg => {
            sent.push(msg);
            return { accepted: [msg.to] };
        },
    }));

    const icsCancel = buildMeetingIcs({
        meetingCode: 'SYNC-1',
        title: 'Release Check, Q4',
        scheduledStart: '2026-12-15T10:00:00.000Z',
        scheduledEnd: '2026-12-15T11:00:00.000Z',
        joinUrl: 'https://qsvc.test/meeting/SYNC-1/preview',
        meetingKind: 'team',
        sequence: 2,
        method: 'CANCEL',
        rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    assert.ok(icsCancel);
    assert.match(icsCancel, /UID:SYNC-1@qsvc\r\n/);
    assert.match(icsCancel, /METHOD:CANCEL\r\n/);
    assert.match(icsCancel, /STATUS:CANCELLED\r\n/);
    assert.match(icsCancel, /SEQUENCE:2\r\n/);
    assert.match(icsCancel, /RRULE:FREQ=WEEKLY;COUNT=4\r\n/);

    const env = {
        QSVC_SMTP_ENABLED: 'true',
        QSVC_SMTP_HOST: 'smtp.ics.internal',
        QSVC_SMTP_PORT: '465',
        QSVC_SMTP_USER: 'ics-only@qsvc.test',
        QSVC_SMTP_PASSWORD: 'ics-app-password',
        WEB_URL: 'https://qsvc.test',
    };

    const unsubToken = createExternalUnsubscribeToken('Guest.User@External.org', 'unit-test-secret');
    assert.equal(verifyExternalUnsubscribeToken(unsubToken, 'unit-test-secret'), 'guest.user@external.org');
    assert.equal(verifyExternalUnsubscribeToken(`${unsubToken}tamper`, 'unit-test-secret'), null);

    await sendMeetingInvitationEmail({
        to: 'guest.user@external.org',
        path: '/meeting/TEAM-10/preview?invite=abc',
        title: 'Architecture Review',
        meetingCode: 'TEAM-10',
        scheduledStart: '2026-12-20T09:00:00.000Z',
        scheduledEnd: '2026-12-20T10:00:00.000Z',
        inviterName: 'Host',
        isExternal: true,
        meetingKind: 'team',
        sequence: 1,
        unsubscribePath: `/api/meetings/invitations/unsubscribe?token=${encodeURIComponent(unsubToken)}`,
    }, env);

    assert.ok(sent[0].icalEvent);
    assert.equal(sent[0].icalEvent.method, 'REQUEST');
    assert.match(sent[0].icalEvent.content, /UID:TEAM-10@qsvc/);
    assert.match(sent[0].icalEvent.content, /SEQUENCE:1/);
    assert.equal(sent[0].headers['List-Unsubscribe'], `<https://qsvc.test/api/meetings/invitations/unsubscribe?token=${encodeURIComponent(unsubToken)}>`);
    assert.equal(sent[0].headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.match(sent[0].html, /Unsubscribe from external meeting invitations/);

    await sendMeetingInvitationEmail({
        to: 'peer@org.internal',
        path: '/meeting/INST-1/preview?invite=xyz',
        title: 'Quick Huddle',
        meetingCode: 'INST-1',
        scheduledStart: '2026-12-20T09:00:00.000Z',
        meetingKind: 'instant',
    }, env);

    assert.equal(sent[1].icalEvent, undefined);
});
