const assert = require('node:assert/strict');
const { test } = require('node:test');
const nodemailer = require('nodemailer');
const { sendInvitation } = require('./invitation-mail.cjs');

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
