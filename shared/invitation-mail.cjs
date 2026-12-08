const nodemailer = require('nodemailer');

let transport;

async function sendInvitation({ to, kind, path }, env = process.env) {
    if (env.QSVC_INVITATION_EMAIL_ENABLED !== 'true' || env.QSVC_DEPLOYMENT === 'onprem') return 'disabled';
    try {
        const user = env.QSVC_SMTP_USER;
        const pass = env.QSVC_SMTP_PASSWORD;
        const host = env.QSVC_SMTP_HOST || 'smtp.hostinger.com';
        const origin = new URL(env.WEB_URL);
        const link = new URL(path, origin);
        if (!user || !pass || !/^https:$/.test(origin.protocol) || origin.username || origin.password ||
            link.origin !== origin.origin || !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(to)) return 'failed';

        transport ??= nodemailer.createTransport({
            host, port: 465, secure: true, auth: { user, pass },
            connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 8000,
            disableFileAccess: true, disableUrlAccess: true,
        });
        const label = kind === 'meeting' ? 'a meeting' : `a QS-VC ${kind} workspace`;
        const result = await transport.sendMail({
            from: { name: 'QS-VC', address: user },
            to: { name: '', address: to },
            subject: `QS-VC invitation to ${label}`,
            text: `You’ve been invited to ${label}.\n\nOpen your invitation:\n${link.href}\n\nIf you weren’t expecting this invitation, you can ignore this email.`,
        });
        return result.accepted.length ? 'sent' : 'failed';
    } catch {
        return 'failed';
    }
}

function sendWorkspaceInvitation(invitation, kind) {
    const token = /[?&]token=([^&#]+)/.exec(invitation.joinUrl)?.[1];
    if (!token) return Promise.resolve('failed');
    return sendInvitation({ to: invitation.email, kind, path: `/${kind.toLowerCase()}/accept?token=${token}` });
}

module.exports = { sendInvitation, sendWorkspaceInvitation };
