const nodemailer = require('nodemailer');

let transport;
let transportKey = '';

const SINGLE_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+$/;
const CR_LF_RE = /[\r\n]/;

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function parseSmtpPort(raw) {
    if (!raw) return 465;
    const port = Number.parseInt(String(raw), 10);
    return Number.isSafeInteger(port) && port >= 1 && port <= 65535 ? port : 465;
}

function smtpAllowOnPrem(env) {
    return env.QSVC_DEPLOYMENT !== 'onprem' || env.QSVC_ONPREM_SMTP_ENABLED === 'true';
}

function hasSmtpCredentials(env = process.env) {
    return Boolean(env.QSVC_SMTP_USER && env.QSVC_SMTP_PASSWORD);
}

function smtpEnabled(env = process.env, { allowAuto = true } = {}) {
    if (!smtpAllowOnPrem(env)) return false;
    if (env.QSVC_SMTP_ENABLED === 'false') return false;
    if (env.QSVC_SMTP_ENABLED === 'true' || env.QSVC_INVITATION_EMAIL_ENABLED === 'true') return true;
    return allowAuto && env.QSVC_INVITATION_EMAIL_ENABLED !== 'false' && hasSmtpCredentials(env);
}

function validateAppLink(path, env = process.env) {
    if (!env.WEB_URL) return null;
    try {
        const origin = new URL(env.WEB_URL);
        const link = new URL(path, origin);
        const isDevLocal = env.NODE_ENV !== 'production'
            && origin.protocol === 'http:'
            && (origin.hostname === 'localhost' || origin.hostname === '127.0.0.1');
        if ((origin.protocol !== 'https:' && !isDevLocal)
            || origin.username
            || origin.password
            || link.origin !== origin.origin) {
            return null;
        }
        return link.toString();
    } catch {
        return null;
    }
}

function getOrCreateTransport(env = process.env) {
    const user = env.QSVC_SMTP_USER;
    const pass = env.QSVC_SMTP_PASSWORD;
    const host = env.QSVC_SMTP_HOST || 'smtp.hostinger.com';
    const port = parseSmtpPort(env.QSVC_SMTP_PORT);
    const secure = env.QSVC_SMTP_SECURE !== undefined && env.QSVC_SMTP_SECURE !== ''
        ? env.QSVC_SMTP_SECURE === 'true'
        : port === 465;
    const nextKey = `${host}|${port}|${secure}|${user || ''}|${pass || ''}`;
    if (!transport || transportKey !== nextKey) {
        transport = nodemailer.createTransport({ host, port, secure, auth: { user, pass } });
        transportKey = nextKey;
    }
    return { client: transport, user, host, port };
}

function resolveSenderAddress(env, fallbackUser) {
    const rawFrom = env.QSVC_SMTP_FROM || env.QSVC_EMAIL_FROM || fallbackUser;
    if (!rawFrom || CR_LF_RE.test(rawFrom)) return fallbackUser;
    return String(rawFrom).trim();
}

function resolveSender(env, fallbackUser, fromName) {
    const address = resolveSenderAddress(env, fallbackUser);
    if (!address) return fallbackUser;
    const match = String(address).match(/^"?([^"<]+?)"?\s*<([^<>]+)>$/);
    if (match) {
        return { name: sanitizeHeader(match[1], 100) || (fromName || 'QS-VC'), address: match[2].trim() };
    }
    return { name: sanitizeHeader(fromName || 'QS-VC', 100) || 'QS-VC', address };
}

function resolveFromString(env, fallbackUser, fromName) {
    const address = resolveSenderAddress(env, fallbackUser);
    if (!address) return undefined;
    if (address.includes('<')) return address;
    const label = sanitizeHeader(fromName || 'QS-VC', 100);
    return label ? `${label} <${address}>` : address;
}

function sanitizeHeader(value, maxLen = 200) {
    return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
}

function escapeIcsText(value) {
    return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\r\n|\r|\n/g, '\\n');
}

function formatIcsUtc(input) {
    const d = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

const MEETING_KIND_LABELS = {
    instant: 'Instant meeting',
    team: 'Team meeting',
    conference: 'Conference',
    town_hall: 'Town hall',
    webinar: 'Webinar',
};

/**
 * Build an RFC 5545 iCalendar (METHOD:REQUEST / CANCEL / PUBLISH) payload with stable UID & SEQUENCE.
 */
function buildMeetingIcs(opts) {
    const code = sanitizeHeader(opts.meetingCode || '', 48).replace(/[^A-Za-z0-9_-]/g, '');
    const uid = `${code || 'meeting'}@qsvc`;
    const method = opts.method === 'CANCEL' || opts.method === 'PUBLISH' ? opts.method : 'REQUEST';
    const sequence = Number.isInteger(opts.sequence) && opts.sequence >= 0 ? opts.sequence : 0;
    const startMs = opts.scheduledStart ? Date.parse(opts.scheduledStart) : NaN;
    if (!Number.isFinite(startMs)) return null;
    const endMsRaw = opts.scheduledEnd ? Date.parse(opts.scheduledEnd) : NaN;
    const endMs = Number.isFinite(endMsRaw) && endMsRaw > startMs ? endMsRaw : startMs + 60 * 60_000;

    const dtStamp = formatIcsUtc(new Date());
    const dtStart = formatIcsUtc(startMs);
    const dtEnd = formatIcsUtc(endMs);
    const title = sanitizeHeader(opts.title || 'QS-VC Meeting', 160);
    const joinUrl = sanitizeHeader(opts.joinUrl || '', 500);
    const descriptionLines = [
        typeof opts.description === 'string' && opts.description.trim()
            ? opts.description.replace(/\r\n|\r/g, '\n').trim().slice(0, 1500)
            : '',
        joinUrl ? `Join QS-VC Meeting: ${joinUrl}` : '',
        code ? `Meeting code: ${code}` : '',
        opts.meetingKind && MEETING_KIND_LABELS[opts.meetingKind] ? `Format: ${MEETING_KIND_LABELS[opts.meetingKind]}` : '',
        'Protected with QS-VC quantum-safe encryption.',
    ].filter(Boolean);

    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//QS-VC//Video Conferencing//EN',
        'CALSCALE:GREGORIAN',
        `METHOD:${method}`,
        'BEGIN:VEVENT',
        `UID:${uid}`,
        `DTSTAMP:${dtStamp}`,
        `DTSTART:${dtStart}`,
        `DTEND:${dtEnd}`,
        `SUMMARY:${escapeIcsText(title)}`,
        `DESCRIPTION:${escapeIcsText(descriptionLines.join('\n'))}`,
        'LOCATION:QS-VC Online',
        ...(joinUrl ? [`URL:${joinUrl}`] : []),
        `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
        `SEQUENCE:${sequence}`,
        'TRANSP:OPAQUE',
    ];

    if (opts.organizerEmail && SINGLE_EMAIL_RE.test(opts.organizerEmail) && !CR_LF_RE.test(opts.organizerEmail)) {
        const orgName = opts.inviterName ? `;CN=${escapeIcsText(sanitizeHeader(opts.inviterName, 80))}` : '';
        lines.push(`ORGANIZER${orgName}:mailto:${opts.organizerEmail.trim()}`);
    }
    if (opts.attendeeEmail && SINGLE_EMAIL_RE.test(opts.attendeeEmail) && !CR_LF_RE.test(opts.attendeeEmail)) {
        const partStat = method === 'CANCEL' ? 'DECLINED' : 'NEEDS-ACTION';
        lines.push(`ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=${partStat}:mailto:${opts.attendeeEmail.trim()}`);
    }
    if (typeof opts.rrule === 'string' && opts.rrule.trim()) {
        const cleanRule = sanitizeHeader(opts.rrule, 160).replace(/^RRULE:/i, '');
        if (/^[A-Z0-9=;,_-]+$/.test(cleanRule)) {
            lines.push(`RRULE:${cleanRule}`);
        }
    }

    lines.push('END:VEVENT', 'END:VCALENDAR');
    return `${lines.join('\r\n')}\r\n`;
}

function sanitizeHeaders(headers) {
    if (!headers || typeof headers !== 'object') return undefined;
    const out = {};
    for (const [key, raw] of Object.entries(headers)) {
        if (!/^[A-Za-z0-9-]+$/.test(key) || raw == null) continue;
        const clean = sanitizeHeader(raw, 500);
        if (clean) out[key] = clean;
    }
    return Object.keys(out).length ? out : undefined;
}

/**
 * Legacy-compatible invitation sender preserved for Workspace invitations and unit tests.
 */
async function sendInvitation({ to, kind, path }, env = process.env) {
    if (env.QSVC_INVITATION_EMAIL_ENABLED !== 'true' || env.QSVC_DEPLOYMENT === 'onprem') return 'disabled';
    try {
        const user = env.QSVC_SMTP_USER;
        const pass = env.QSVC_SMTP_PASSWORD;
        if (!user || !pass || !env.WEB_URL) return reportFailure(kind, 'CONFIGURATION');
        const link = validateAppLink(path, env);
        if (!link || typeof to !== 'string' || !SINGLE_EMAIL_RE.test(to)) {
            return reportFailure(kind, 'INVALID_DESTINATION');
        }
        const from = resolveSender(env, user);
        const { client } = getOrCreateTransport(env);
        const label = kind === 'meeting' ? 'meeting' : `${kind} workspace`;
        await client.sendMail({
            from,
            to,
            subject: `Your QS-VC ${label} invitation`,
            text: `You have been invited to join a QS-VC ${label}.\n\nAccept your invitation: ${link}\n`,
        });
        return 'sent';
    } catch (error) {
        return reportFailure(kind, error?.code || 'SEND_FAILED');
    }
}

function sendWorkspaceInvitation(invitation, kind, env = process.env) {
    const url = new URL(invitation.joinUrl);
    return sendInvitation({ to: invitation.email, kind, path: `${url.pathname}${url.search}` }, env);
}

/**
 * Send any email over configured SMTP transport (Hostinger / corporate relay / port 465 or 587).
 */
async function sendSmtpMail({ to, subject, text, html, replyTo, category = 'smtp', fromName, headers, icalEvent }, env = process.env) {
    const explicitlyEnabled = env.QSVC_SMTP_ENABLED === 'true' || env.QSVC_INVITATION_EMAIL_ENABLED === 'true';
    if (!smtpEnabled(env, { allowAuto: true })) return 'disabled';
    if (!hasSmtpCredentials(env)) {
        return explicitlyEnabled ? reportFailure(category, 'CONFIGURATION') : 'disabled';
    }
    if (typeof to !== 'string' || !SINGLE_EMAIL_RE.test(to)) {
        return reportFailure(category, 'INVALID_DESTINATION');
    }
    const cleanSubject = sanitizeHeader(subject, 240);
    if (!cleanSubject) return reportFailure(category, 'INVALID_SUBJECT');
    try {
        const { client, user } = getOrCreateTransport(env);
        const from = resolveSender(env, user, fromName);
        const cleanReplyTo = replyTo && SINGLE_EMAIL_RE.test(replyTo) && !CR_LF_RE.test(replyTo) ? replyTo : undefined;
        const cleanHeaders = sanitizeHeaders(headers);
        const hasIcal = Boolean(icalEvent && typeof icalEvent.content === 'string' && icalEvent.content.length > 0);
        await client.sendMail({
            from,
            to,
            subject: cleanSubject,
            text,
            ...(html ? { html } : {}),
            ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
            ...(cleanHeaders ? { headers: cleanHeaders } : {}),
            ...(hasIcal ? {
                icalEvent: {
                    filename: icalEvent.filename || 'invite.ics',
                    method: icalEvent.method || 'REQUEST',
                    content: icalEvent.content,
                },
            } : {}),
        });
        return 'sent';
    } catch (error) {
        return reportFailure(category, error?.code || 'SEND_FAILED');
    }
}

/**
 * Unified transactional email helper: uses SMTP when configured, falling back to Resend HTTP API.
 */
async function sendTransactionalMail({ to, subject, text, html, replyTo, category = 'transactional', fromName, headers, icalEvent }, env = process.env) {
    const smtpStatus = await sendSmtpMail({ to, subject, text, html, replyTo, category, fromName, headers, icalEvent }, env);
    if (smtpStatus === 'sent') return 'sent';

    const apiKey = env.QSVC_EMAIL_API_KEY;
    const from = resolveFromString(env, env.QSVC_SMTP_FROM || env.QSVC_EMAIL_FROM, fromName);
    if (apiKey && from && smtpAllowOnPrem(env)) {
        if (typeof to !== 'string' || !SINGLE_EMAIL_RE.test(to)) return 'failed';
        try {
            const cleanHeaders = sanitizeHeaders(headers);
            const hasIcal = Boolean(icalEvent && typeof icalEvent.content === 'string' && icalEvent.content.length > 0);
            const response = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    from,
                    to: [to],
                    subject: sanitizeHeader(subject, 240),
                    text,
                    ...(html ? { html } : {}),
                    ...(cleanHeaders ? { headers: cleanHeaders } : {}),
                    ...(hasIcal ? {
                        attachments: [{
                            filename: icalEvent.filename || 'invite.ics',
                            content: Buffer.from(icalEvent.content, 'utf8').toString('base64'),
                        }],
                    } : {}),
                }),
                signal: AbortSignal.timeout(8000),
            });
            return response.ok ? 'sent' : reportFailure(category, `RESEND_${response.status}`);
        } catch (error) {
            return reportFailure(category, error?.code || 'RESEND_FAILED');
        }
    }

    return smtpStatus;
}

/**
 * Rich QS-VC meeting invitation email (supports internal org members and EXT external email recipients).
 */
async function sendMeetingInvitationEmail(opts, env = process.env) {
    if (env.QSVC_INVITATION_EMAIL_ENABLED === 'false' && env.QSVC_SMTP_ENABLED !== 'true') {
        return 'disabled';
    }
    if (!smtpAllowOnPrem(env)) return 'disabled';
    if (!smtpEnabled(env, { allowAuto: true }) && !(env.QSVC_EMAIL_API_KEY && env.QSVC_EMAIL_FROM)) {
        return 'disabled';
    }
    const link = validateAppLink(opts.path, env);
    if (!link) return reportFailure('meeting', 'CONFIGURATION');

    const title = sanitizeHeader(opts.title || 'QS-VC Meeting', 160);
    const code = sanitizeHeader(opts.meetingCode || '', 40);
    const inviter = sanitizeHeader(opts.inviterName || 'An organiser', 100);
    const roleLabel = opts.role === 'co-host' ? 'Co-host' : 'Participant';
    const formatLabel = opts.meetingKind && MEETING_KIND_LABELS[opts.meetingKind] ? MEETING_KIND_LABELS[opts.meetingKind] : '';
    const extBadge = opts.isExternal ? '[EXT] ' : '';
    const timeLine = opts.scheduledStart
        ? `When: ${new Date(opts.scheduledStart).toUTCString()}${opts.scheduledEnd ? ` – ${new Date(opts.scheduledEnd).toUTCString()}` : ''}`
        : 'When: Instant meeting — open when the host starts';
    const unsubscribeUrl = opts.isExternal && opts.unsubscribePath ? validateAppLink(opts.unsubscribePath, env) : null;
    const headers = unsubscribeUrl
        ? {
            'List-Unsubscribe': `<${unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        }
        : undefined;
    const attachIcs = opts.meetingKind !== 'instant' && Boolean(opts.scheduledStart);
    const agendaText = typeof opts.description === 'string' ? opts.description.trim().slice(0, 1000) : '';
    const icsContent = attachIcs
        ? buildMeetingIcs({
            meetingCode: code,
            title,
            description: agendaText || undefined,
            scheduledStart: opts.scheduledStart,
            scheduledEnd: opts.scheduledEnd,
            joinUrl: link,
            inviterName: inviter,
            attendeeEmail: opts.to,
            meetingKind: opts.meetingKind,
            sequence: opts.sequence ?? 0,
            method: opts.icsMethod || 'REQUEST',
            rrule: opts.rrule,
        })
        : null;

    const subject = `${opts.isUpdate ? 'Updated: ' : opts.isReminder ? 'Reminder: ' : ''}${extBadge}Invitation: ${title} on QS-VC`;
    const text = [
        `${inviter} ${opts.isUpdate ? 'updated the schedule for' : 'invited you to join'} "${title}" on QS-VC.`,
        formatLabel ? `Meeting type: ${formatLabel}` : '',
        code ? `Meeting code: ${code}` : '',
        timeLine,
        `Role: ${roleLabel}${opts.isExternal ? ' (External participant)' : ''}`,
        agendaText ? `\nAgenda:\n${agendaText}` : '',
        '',
        `Join meeting: ${link}`,
        '',
        'Secured with quantum-safe encryption on QS-VC.',
        unsubscribeUrl ? `Unsubscribe from external meeting emails: ${unsubscribeUrl}` : '',
    ].filter(Boolean).join('\n');

    const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d141d;color:#edf5fa;padding:24px;margin:0;">
<div style="max-width:540px;margin:0 auto;background:#131b26;border:1px solid #263547;border-radius:14px;padding:24px;">
  <div style="display:flex;align-items:center;gap:8px;margin-bottom:14px;flex-wrap:wrap;">
    <span style="display:inline-block;padding:3px 9px;border-radius:999px;background:#006d77;color:#fff;font-size:11px;font-weight:700;letter-spacing:.04em;">QS-VC</span>
    ${formatLabel ? `<span style="display:inline-block;padding:3px 9px;border-radius:999px;background:#192838;border:1px solid #2e4359;color:#a5d8dd;font-size:11px;font-weight:600;">${escapeHtml(formatLabel)}</span>` : ''}
    ${opts.isExternal ? '<span style="display:inline-block;padding:3px 9px;border-radius:999px;background:#3a2710;border:1px solid #c98a35;color:#ffd28a;font-size:11px;font-weight:700;">EXT · External</span>' : ''}
  </div>
  <h2 style="margin:0 0 8px;font-size:20px;color:#fff;">${escapeHtml(title)}</h2>
  <p style="margin:0 0 16px;color:#b2c4d6;font-size:14px;line-height:1.5;"><strong>${escapeHtml(inviter)}</strong> invited you as a <strong>${escapeHtml(roleLabel)}</strong>.</p>
  <div style="background:#0f1722;border:1px solid #223042;border-radius:10px;padding:12px 14px;margin-bottom:18px;font-size:13px;color:#d6e3ef;line-height:1.6;">
    ${code ? `<div><strong>Meeting code:</strong> <code style="color:#43d9c2;">${escapeHtml(code)}</code></div>` : ''}
    <div>${escapeHtml(timeLine)}</div>
    ${agendaText ? `<div style="margin-top:8px;padding-top:8px;border-top:1px solid #223042;white-space:pre-wrap;color:#b2c4d6;">${escapeHtml(agendaText)}</div>` : ''}
  </div>
  <a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:#006d77;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;">Join QS-VC meeting</a>
  <p style="margin:16px 0 0;font-size:12px;color:#7e93a8;">Or open this link directly:<br><span style="color:#9cc9cf;word-break:break-all;">${escapeHtml(link)}</span></p>
  ${unsubscribeUrl ? `<p style="margin:16px 0 0;padding-top:12px;border-top:1px solid #223042;font-size:11px;color:#7e93a8;">Received as an external guest. <a href="${escapeHtml(unsubscribeUrl)}" style="color:#9cc9cf;">Unsubscribe from external meeting invitations</a>.</p>` : ''}
</div></body></html>`;

    return sendTransactionalMail({
        to: opts.to,
        subject,
        text,
        html,
        category: 'meeting',
        fromName: 'QS-VC Meetings',
        headers,
        ...(icsContent ? {
            icalEvent: {
                filename: `${(code || 'qsvc-meeting').toLowerCase()}.ics`,
                method: opts.icsMethod || 'REQUEST',
                content: icsContent,
            },
        } : {}),
    }, env);
}

/**
 * Webinar registration & approval notifications over SMTP / transactional mail.
 */
async function sendWebinarEmail(opts, env = process.env) {
    if (env.QSVC_INVITATION_EMAIL_ENABLED === 'false' && env.QSVC_SMTP_ENABLED !== 'true') {
        return 'disabled';
    }
    const statusLink = validateAppLink(opts.statusPath || '/', env);
    const title = sanitizeHeader(opts.webinarTitle || 'QS-VC Webinar', 160);
    const name = sanitizeHeader(opts.name || 'Attendee', 100);
    const code = sanitizeHeader(opts.meetingCode || '', 40);
    const when = opts.scheduledStart ? new Date(opts.scheduledStart).toUTCString() : '';

    let subject = `Webinar update: ${title}`;
    let headline = '';
    let bodyLine = '';
    if (opts.type === 'registered') {
        subject = `Registration received: ${title}`;
        headline = 'Your webinar registration is pending review';
        bodyLine = 'The organiser has received your registration and will notify you once approved.';
    } else if (opts.type === 'approved') {
        subject = `Confirmed: ${title} webinar pass`;
        headline = 'You are approved to attend';
        bodyLine = code ? `Your webinar room code is ${code}. Open your registration page in the browser you registered with to enter the room.` : 'Open your registration page to enter the webinar room.';
    } else {
        subject = `Registration update: ${title}`;
        headline = 'Registration not approved';
        bodyLine = 'Unfortunately, your registration could not be confirmed for this session.';
    }

    const text = [
        `Hello ${name},`,
        '',
        headline,
        `Webinar: ${title}`,
        when ? `Scheduled start: ${when}` : '',
        bodyLine,
        statusLink ? `Webinar page: ${statusLink}` : '',
    ].filter(Boolean).join('\n');

    const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d141d;color:#edf5fa;padding:24px;margin:0;">
<div style="max-width:540px;margin:0 auto;background:#131b26;border:1px solid #263547;border-radius:14px;padding:24px;">
  <span style="display:inline-block;padding:3px 9px;border-radius:999px;background:#006d77;color:#fff;font-size:11px;font-weight:700;">QS-VC WEBINAR</span>
  <h2 style="margin:12px 0 8px;font-size:20px;color:#fff;">${escapeHtml(headline)}</h2>
  <p style="margin:0 0 12px;color:#b2c4d6;font-size:14px;line-height:1.5;">Hello ${escapeHtml(name)},</p>
  <p style="margin:0 0 16px;color:#d6e3ef;font-size:14px;line-height:1.6;"><strong>${escapeHtml(title)}</strong>${when ? `<br>${escapeHtml(when)}` : ''}</p>
  <p style="margin:0 0 18px;color:#b2c4d6;font-size:14px;line-height:1.5;">${escapeHtml(bodyLine)}</p>
  ${statusLink ? `<a href="${escapeHtml(statusLink)}" style="display:inline-block;padding:11px 18px;border-radius:10px;background:#006d77;color:#fff;text-decoration:none;font-weight:600;font-size:14px;">Open webinar status page</a>` : ''}
</div></body></html>`;

    return sendTransactionalMail({
        to: opts.to,
        subject,
        text,
        html,
        category: 'webinar',
        fromName: 'QS-VC Webinars',
    }, env);
}

function reportFailure(kind, reason) {
    console.warn(`Invitation email (${kind}) not sent: ${reason}`);
    return 'failed';
}

module.exports = {
    sendInvitation,
    sendWorkspaceInvitation,
    sendSmtpMail,
    sendTransactionalMail,
    sendMeetingInvitationEmail,
    sendWebinarEmail,
    buildMeetingIcs,
    validateAppLink,
};
