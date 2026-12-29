import { createAndSendMeetingInvitations, hashInviteAccessToken, inviteMembersBody, notifyInviteesOfScheduleUpdate, resendMeetingInvitationEmail, unsubscribeExternalEmail } from './invitations.js';
import { buildMeetingIcs } from '../../../shared/invitation-mail.cjs';
import { editScheduleSchema, evaluateScheduleUpdate } from './schedule-helpers.js';
import { registerBrandingRoutes } from './branding.js';
import { webinarsRouter } from './webinars.js';
import { displaysRouter } from './displays.js';
import { registerSessionReportRoutes } from './session-reports.js';
import { roomDialHandler } from './room-dial.js';
import { serviceSecret } from '../../../shared/service-secrets.cjs';
import { getScheduleQuota, reserveScheduleQuota, WEEKLY_SCHEDULE_LIMIT } from './schedule-quota.js';
import { scheduleOccurrences, withinSchedulingWindow } from './schedule-occurrences.js';
import { meetingAuth, requireFeature, type AuthPayload } from './auth.js';
import jwt from 'jsonwebtoken';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { z } from 'zod';
import { roomDeviceImport } from './room-device-import.js';
import rateLimit from 'express-rate-limit';
import http from 'http';
import { Pool } from 'pg';
import { databaseConfig } from '../../../shared/database.cjs';
import { tenantDatabase } from '../../../shared/tenant-database.cjs';
import { canViewOrganisationMeetings, delegatedMeetingAccess, personalMeetingVisibility } from './meeting-visibility.js';
import { meetingRange } from './meeting-range.js';
import { v4 as uuidv4 } from 'uuid';
import { generateMeetingCode, insertWithUniqueMeetingCodes } from './meeting-code.js';
import dotenv from 'dotenv';
import pino from 'pino';
import { attachSignalingIfAvailable } from './signaling-bridge.js';
import { disableDemoPersistence } from './demo-storage-policy.js';
import { createMeetingSchema } from './meeting-validation.js';
import { normalizeMeetingSettings } from './meeting-settings.js';
import { DEFAULT_MEETING_PARTICIPANT_LIMIT, meetingParticipantLimit } from '../../../shared/meeting-capacity.cjs';
import meetingInvitation from '../../../shared/meeting-invitation.cjs';
import { transcriptAsSrt, transcriptAsText, transcriptBody } from './transcripts.js';
import crypto from 'node:crypto';
import { endHostedMeeting } from './cancel-meeting.js';
import { removeHostedMeeting } from './remove-meeting.js';

const { createMeetingInviteToken } = meetingInvitation;

dotenv.config({ path: '../../.env' });
for (const name of ['INTERNAL_AUTH_SECRET', 'MEETING_POLICY_SECRET', 'INVITATION_SECRET'] as const) serviceSecret(name);

const logger = pino({
    transport: process.env.NODE_ENV === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
    level: process.env.LOG_LEVEL || 'info',
    name: 'qsvc-meeting',
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// VALIDATION SCHEMAS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const maxMeetingParticipants = meetingParticipantLimit();
const defaultMeetingParticipants = Math.min(100, maxMeetingParticipants);

const guestParticipantLimit = Math.min(DEFAULT_MEETING_PARTICIPANT_LIMIT, maxMeetingParticipants);
const createMeetingBody = createMeetingSchema(maxMeetingParticipants);
const validateMeetingBody = validateBody(createMeetingBody);
const validateGuestMeetingBody = validateBody(createMeetingSchema(guestParticipantLimit));

const updateMeetingStatusBody = z.object({
    status: z.enum(['waiting', 'active', 'ended']),
});

const joinParticipantBody = z.object({
    userId: z.string().uuid().optional(),
    displayName: z.string().min(1).max(100)
        .transform((s) => s.trim().replace(/<[^>]*>/g, '')),
    role: z.enum(['host', 'co-host', 'participant']).default('participant'),
    deviceType: z.enum(['desktop', 'mobile', 'room-system']).optional(),
    userAgent: z.string().max(500).optional(),
});

const chatMessageBody = z.object({
    senderId: z.string().uuid().optional(),
    senderName: z.string().min(1).max(100)
        .transform((s) => s.trim().replace(/<[^>]*>/g, '')),
    content: z.string().min(1, 'Message cannot be empty').max(4096)
        .transform((s) => s.trim().replace(/<script[^>]*>.*?<\/script>/gi, '')),
    type: z.enum(['text', 'file', 'system']).default('text'),
});

const updateInvitationBody = z.object({
    action: z.enum(['accept', 'decline', 'revoke']),
});

const createGuestTokenBody = z.object({
    expiresInHours: z.number().int().min(1).max(720).default(24),
    maxUses: z.number().int().min(1).max(1000).default(100),
});

function validateBody<T>(schema: z.ZodSchema<T>) {
    return (req: Request, res: Response, next: NextFunction) => {
        const result = schema.safeParse(req.body);
        if (!result.success) {
            return res.status(400).json({
                error: 'Validation failed',
                details: result.error.issues.map((i) => ({
                    field: i.path.join('.'),
                    message: i.message,
                })),
            });
        }
        req.body = result.data;
        next();
    };
}

const app = express();
app.disable('x-powered-by');
app.disable('x-powered-by'); // Do not advertise the framework (OWASP A05).
app.set('trust proxy', 1);

// CORS: merge env with production defaults so stale Render env can't lock out Vercel
const DEFAULT_CORS_ORIGINS = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'https://qs-vc.vercel.app',
    'https://dist-puce-one-68.vercel.app',
];
const corsOriginsEnv = process.env.CORS_ORIGINS;
const allowedOrigins = corsOriginsEnv === '*'
    ? true
    : [...new Set([
        ...(corsOriginsEnv ? corsOriginsEnv.split(',').map((o) => o.trim()).filter(Boolean) : []),
        ...DEFAULT_CORS_ORIGINS,
    ])];
app.use(cors({
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    credentials: true,
}));
const transcriptJson = express.json({ limit: '2mb' });
const displayPlaylistJson = express.json({ limit: '256kb' });
const meetingJson = express.json({ limit: '100kb' });
app.use((req, res, next) => {
    if (/^\/api\/internal\/meetings\/[^/]+\/transcript$/.test(req.path)) return transcriptJson(req, res, next);
    if (req.method === 'PATCH' && /^\/api\/meetings\/displays\/[^/]+\/?$/i.test(req.path)) return displayPlaylistJson(req, res, next);
    return meetingJson(req, res, next);
});
app.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 100, skip: req => { if (/^\/api\/meetings\/displays(?:\/|$)/.test(req.path)) return true; if (!req.path.startsWith('/api/internal/meetings/')) return false; try { jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), serviceSecret('MEETING_POLICY_SECRET'), { algorithms: ['HS256'], audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', maxAge: 30 }); return true; } catch { return false; } }, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests' } }));
const meetingCodeLookupLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many meeting-code lookup attempts' } });

const PORT = parseInt(process.env.PORT || process.env.MEETING_PORT || '4003', 10);
const AUTH_URL = process.env.AUTH_INTERNAL_URL || 'http://localhost:4002';

const rawPool = new Pool(databaseConfig({ ...process.env, DATABASE_URL: process.env.MEETING_DATABASE_URL || process.env.DATABASE_URL }));
const pool = tenantDatabase(rawPool);
// Idle connections can fail during database restarts without a pending request.
rawPool.on('error', () => logger.warn('Database connection lost; the pool will reconnect on demand'));

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// AUTH MIDDLEWARE
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const authMiddleware = meetingAuth(AUTH_URL, (tenantId, next) => pool.runWithTenant(tenantId, next));
const scheduleFeature = requireFeature(AUTH_URL, 'meeting_scheduling');
const formatFeatures = { team: 'team_meetings', conference: 'conference_meetings', town_hall: 'town_halls', webinar: 'webinars' } as const;
function requireMeetingFormat(req: Request, res: Response, next: NextFunction) {
    const kind = normalizeMeetingSettings(req.body?.settings).meetingKind;
    if (kind === 'instant') return next();
    return requireFeature(AUTH_URL, formatFeatures[kind])(req, res, next);
}
function requireScheduledMeeting(req: Request, res: Response, next: NextFunction) {
    const { scheduledStart, type, inviteeUserIds, inviteeEmails, invitees } = req.body || {};
    if (scheduledStart || type === 'scheduled' || type === 'recurring'
        || inviteeUserIds?.length || inviteeEmails?.length || invitees?.length) return scheduleFeature(req, res, next);
    return next();
}
registerSessionReportRoutes(app, pool, rawPool, authMiddleware);
registerBrandingRoutes(app, pool, rawPool, authMiddleware);
// Never derive invitation destinations from request Host or forwarding headers.
app.get('/api/meetings/site-origin', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ origin: process.env.WEB_URL || null });
});

app.get('/api/meetings/capacity', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ maxParticipants: maxMeetingParticipants, guestMaxParticipants: guestParticipantLimit });
});
app.use('/api/meetings/webinars', webinarsRouter(rawPool, authMiddleware, scheduleFeature));
app.use('/api/meetings/displays', displaysRouter(rawPool, authMiddleware, logger, AUTH_URL));

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// MEETING CODE GENERATOR
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ROUTES
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

app.post('/api/internal/room-numbers/:number/resolve', roomDialHandler(pool));

app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'qsvc-meeting' });
});

app.get('/ready', async (_req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ status: 'ready' });
    } catch {
        res.status(503).json({ status: 'unavailable', dependency: 'database' });
    }
});

const guestHostingEnabled = process.env.QSVC_DEPLOYMENT !== 'onprem' && process.env.QSVC_ENTERPRISE_TERMS_REQUIRED !== 'yes';

function issueSessionMeeting(start: number, user: AuthPayload | undefined, settings: z.infer<typeof createMeetingBody>['settings']) {
    const meetingCode = `QS-S-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    const inviteToken = meetingInvitation.createSessionMeetingInvite(meetingCode, {
        hostId: user?.sub ?? `guest:${meetingCode}`,
        expiresAt: start + 86_400_000,
        meetingKind: settings?.meetingKind ?? (settings?.webinar ? 'town_hall' : user ? 'conference' : 'instant'),
        e2eeRequired: settings?.e2eeRequired ?? true,
        maxParticipants: settings?.maxParticipants ?? defaultMeetingParticipants,
    });
    return { meetingCode, inviteToken, guestHostToken: user ? undefined : meetingInvitation.createGuestHostToken(meetingCode) };
}

function allowedGuestKind(settings: z.infer<typeof createMeetingBody>['settings']): boolean {
    return !settings?.webinar && (!settings?.meetingKind || settings.meetingKind === 'instant');
}

// Quick meeting creation (no auth required — for demo/guest access)
app.post('/api/meetings/create', guestHostingEnabled ? validateGuestMeetingBody : (_req, _res, next) => next(), async (req, res) => {
    try {
        if (guestHostingEnabled) {
            const { settings } = req.body as z.infer<typeof createMeetingBody>;
            if (!allowedGuestKind(settings)) return res.status(403).json({ error: 'Guests can only create instant meetings.' });
            const issued = issueSessionMeeting(Date.now(), undefined, settings);
            const base = (process.env.WEB_URL || 'https://qs-vc.vercel.app').replace(/\/$/, '');
            res.setHeader('Cache-Control', 'no-store');
            return res.json({ ...issued, joinUrl: `${base}/meeting/${issued.meetingCode}/preview?invite=${encodeURIComponent(issued.inviteToken)}` });
        }
        let meetingCode: string;
        const WEB_URL = (process.env.WEB_URL || 'https://qs-vc.vercel.app').replace(/\/$/, '');

        // The database's unique constraint is the final collision guard. Only dev/demo
        // mode may continue without persistence when PostgreSQL is unavailable.
        try {
            const created = await insertWithUniqueMeetingCodes(1, ([code]) => pool.runWithTenant('00000000-0000-0000-0000-000000000001', () => pool.query(
                `INSERT INTO meetings (id, tenant_id, meeting_code, title, host_id, type, status, settings)
                 VALUES ($1, '00000000-0000-0000-0000-000000000001', $2, 'Quick Meeting', NULL, 'instant', 'waiting', '{}')`,
                [uuidv4(), code]
            )));
            meetingCode = created.codes[0];
        } catch (dbErr: any) {
            if (process.env.NODE_ENV === 'production' || dbErr?.name === 'MeetingCodeCollisionError') throw dbErr;
            logger.warn('DB insert skipped (demo mode): ' + dbErr.message);
            meetingCode = generateMeetingCode();
        }
        const inviteToken = createMeetingInviteToken(meetingCode);

        res.json({
            meetingCode,
            inviteToken,
            joinUrl: `${WEB_URL}/meeting/${meetingCode}/preview?invite=${encodeURIComponent(inviteToken)}`,
        });
    } catch (err: any) {
        logger.error(err, 'Failed to create quick meeting');
        res.status(500).json({ error: 'Failed to create meeting' });
    }
});

// Create instant or scheduled meeting
app.post('/api/meetings', authMiddleware, validateMeetingBody, requireMeetingFormat, requireScheduledMeeting, async (req, res) => {
    try {
        const user = (req as any).user as AuthPayload;
        const { title, type, scheduledStart, scheduledEnd, settings, inviteeUserIds, inviteeEmails, invitees } = req.body as z.infer<typeof createMeetingBody>;
        const startMs = scheduledStart ? Date.parse(scheduledStart) : NaN;
        const endMs = scheduledEnd ? Date.parse(scheduledEnd) : NaN;
        if (scheduledStart && !Number.isFinite(startMs)) {
            return res.status(400).json({ error: 'Invalid scheduledStart date.' });
        }
        if (scheduledEnd && (!scheduledStart || !Number.isFinite(endMs) || endMs <= startMs)) {
            return res.status(400).json({ error: 'scheduledEnd must be after scheduledStart.' });
        }
        const effectiveType = scheduledStart ? (type === 'recurring' ? 'recurring' : 'scheduled') : (type || 'instant');
        const effectiveTitle = title || (effectiveType === 'scheduled' ? 'Scheduled Meeting' : 'Instant Meeting');
        const normalizedSettings = normalizeMeetingSettings(settings);
        const id = uuidv4();

        const created = await insertWithUniqueMeetingCodes(1, ([code]) => pool.query(
            `INSERT INTO meetings (id, tenant_id, meeting_code, title, host_id, type, status, scheduled_start, scheduled_end, settings)
       VALUES ($1, $2, $3, $4, $5, $6, 'waiting', $7, $8, $9)`,
            [
                id,
                user.tenantId,
                code,
                effectiveTitle,
                user.sub,
                effectiveType,
                scheduledStart ?? null,
                scheduledEnd ?? null,
                JSON.stringify(normalizedSettings),
            ]
        ));
        const meetingCode = created.codes[0];
        const inviteToken = createMeetingInviteToken(meetingCode);

        const hasInvites = Boolean(inviteeUserIds?.length || inviteeEmails?.length || invitees?.length);
        const inviteResult = hasInvites
            ? await createAndSendMeetingInvitations({
                pool,
                rawPool,
                meeting: {
                    id,
                    tenantId: user.tenantId,
                    meetingCode,
                    title: effectiveTitle,
                    hostId: user.sub,
                    scheduledStart: scheduledStart ?? null,
                    scheduledEnd: scheduledEnd ?? null,
                    meetingKind: normalizedSettings.meetingKind,
                },
                inviter: user,
                inviteeUserIds,
                inviteeEmails,
                invitees,
            })
            : null;

        logger.info(`Meeting created: ${meetingCode} by ${user.displayName}`);
        res.status(201).json({
            id,
            meetingCode,
            title: effectiveTitle,
            type: effectiveType,
            meetingKind: normalizedSettings.meetingKind,
            e2eeRequired: settings?.e2eeRequired !== false,
            scheduledStart: scheduledStart ?? null,
            scheduledEnd: scheduledEnd ?? null,
            inviteToken,
            joinUrl: `${process.env.WEB_URL || 'https://qs-vc.vercel.app'}/meeting/${meetingCode}/preview?invite=${encodeURIComponent(inviteToken)}`,
            hostId: user.sub,
            ...(inviteResult ? { invitations: inviteResult.invitations, emailDelivery: inviteResult.emailDelivery, emailSummary: inviteResult.emailSummary } : {}),
        });
    } catch (err: any) {
        logger.error(err, 'Failed to create meeting');
        res.status(500).json({ error: 'Failed to create meeting' });
    }
});

// Issue invitations without storing schedules for ephemeral tabs, except signed-in webinars which require DB rooms for registration.
app.post('/api/meetings/schedule', (req, res, next) => {
    if (guestHostingEnabled && !req.headers.authorization) return next();
    return authMiddleware(req, res, next);
}, (req, res, next) => (req.headers.authorization ? validateMeetingBody : validateGuestMeetingBody)(req, res, next), scheduleFeature, requireMeetingFormat, async (req, res) => {
    const user = (req as any).user as AuthPayload | undefined;
    const { title, scheduledStart, scheduledEnd, settings, recurrence, inviteeUserIds, inviteeEmails, invitees }: z.infer<typeof createMeetingBody> = req.body;
    const hasInvites = Boolean(inviteeUserIds?.length || inviteeEmails?.length || invitees?.length);
    if (!user && !allowedGuestKind(settings)) {
        return res.status(403).json({ error: 'Sign in with an eligible plan to schedule meetings.' });
    }
    const times = scheduledStart && scheduleOccurrences(scheduledStart, scheduledEnd, recurrence);
    const now = Date.now();
    if (!times || !times.every(time => Date.parse(time.scheduledStart) > now)) {
        return res.status(400).json({ error: 'Choose a future start and an end after the start.' });
    }
    if ((!user || !guestHostingEnabled) && !withinSchedulingWindow(times, now)) {
        return res.status(400).json({ error: 'Choose start times within the next 72 hours.' });
    }
    if (guestHostingEnabled && user && times.length > WEEKLY_SCHEDULE_LIMIT) {
        return res.status(429).json({ error: 'You can schedule up to seven meetings in a rolling week.' });
    }
    try {
        const normalizedSettings = normalizeMeetingSettings(settings);
        if (guestHostingEnabled && user && !await reserveScheduleQuota(pool, user, times.length)) {
            return res.status(429).json({ error: 'You can schedule up to seven meetings in a rolling week. Repeated meetings count individually.' });
        }
        let occurrences;
        let emailDelivery: string | undefined;
        let emailSummary: { sent: number; failed: number; disabled: number; unsubscribed?: number } | undefined;
        let invitedCount = 0;
        const meetingDescription = typeof (normalizedSettings as Record<string, unknown>).description === 'string'
            ? (normalizedSettings as Record<string, unknown>).description as string
            : undefined;
        if (user) {
            const ids = times.map(() => uuidv4());
            const meetingType = recurrence && times.length > 1 ? 'recurring' : 'scheduled';
            const meetingTitle = title?.trim() || (normalizedSettings.meetingKind === 'webinar' ? 'Webinar' : normalizedSettings.meetingKind === 'town_hall' ? 'Town hall' : 'Scheduled Meeting');
            const settingsJson = JSON.stringify(normalizedSettings);
            const created = await insertWithUniqueMeetingCodes(times.length, codes => pool.runWithTenant(user.tenantId, () => pool.query(
                `INSERT INTO meetings (id, tenant_id, meeting_code, title, host_id, type, status, scheduled_start, scheduled_end, settings)
                 SELECT id, $1, code, $2, $3, $4, 'waiting', s, e, $5::jsonb
                 FROM unnest($6::uuid[], $7::text[], $8::timestamptz[], $9::timestamptz[]) AS t(id, code, s, e)`,
                [
                    user.tenantId,
                    meetingTitle,
                    user.sub,
                    meetingType,
                    settingsJson,
                    ids,
                    codes,
                    times.map(t => t.scheduledStart),
                    times.map(t => t.scheduledEnd),
                ],
            )));
            occurrences = times.map((time, index) => {
                const meetingCode = created.codes[index];
                return {
                    ...time,
                    id: ids[index],
                    persisted: true,
                    meetingCode,
                    inviteToken: createMeetingInviteToken(meetingCode),
                };
            });
            if (hasInvites) {
                const seriesRRule = recurrence && times.length > 1
                    ? `FREQ=${recurrence.frequency.toUpperCase()};COUNT=${times.length}`
                    : undefined;
                for (let index = 0; index < occurrences.length; index++) {
                    const occ = occurrences[index];
                    const invRes = await createAndSendMeetingInvitations({
                        pool,
                        rawPool,
                        meeting: {
                            id: occ.id,
                            tenantId: user.tenantId,
                            meetingCode: occ.meetingCode,
                            title: meetingTitle,
                            description: meetingDescription,
                            hostId: user.sub,
                            scheduledStart: occ.scheduledStart,
                            scheduledEnd: occ.scheduledEnd,
                            meetingKind: normalizedSettings.meetingKind,
                            rrule: seriesRRule,
                        },
                        inviter: user,
                        inviteeUserIds,
                        inviteeEmails,
                        invitees,
                        skipEmail: index > 0,
                    });
                    if (index === 0) {
                        emailDelivery = invRes.emailDelivery;
                        emailSummary = invRes.emailSummary;
                        invitedCount = invRes.invitations.length;
                    }
                }
            }
        } else {
            occurrences = times.map(time => ({ ...time, ...issueSessionMeeting(Date.parse(time.scheduledStart), user, settings) }));
        }
        res.setHeader('Cache-Control', 'no-store');
        return res.status(201).json({
            occurrences,
            persisted: Boolean(user),
            ...(hasInvites ? { emailDelivery, emailSummary, invitedCount } : {}),
        });
    } catch (error) {
        logger.warn({ error }, 'Could not issue meeting invitations');
        return res.status(503).json({ error: 'Could not create invitations. Try again.' });
    }
});

// Get meeting by code
app.get('/api/internal/meetings/:code', async (req, res) => {
    try {
        jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), serviceSecret('MEETING_POLICY_SECRET'), { algorithms: ['HS256'], audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', maxAge: 30 });
    } catch { return res.status(401).json({ error: 'Invalid service authentication' }); }
    try {
        const code = String(req.params.code).toUpperCase();
        const [result, tenantRes] = await Promise.all([
            pool.query('SELECT * FROM public.qsvc_meeting_by_code($1)', [code]),
            rawPool.query('SELECT public.qsvc_meeting_tenant_id($1) AS tenant_id', [code]).catch(() => ({ rows: [] as any[] })),
        ]);
        if (!result.rows.length) return res.status(404).json({ error: 'Meeting not found' });
        const row = result.rows[0];
        res.setHeader('Cache-Control', 'no-store');
        res.json({ hostId: row.host_id, tenantId: tenantRes.rows[0]?.tenant_id || null, status: row.status, settings: row.settings || {} });
    } catch { res.status(503).json({ error: 'Meeting storage unavailable' }); }
});

// In-meeting "Report a problem". Guests can report too, so no sign-in is required;
// the global rate limit applies and diagnostics are size-capped.
const problemReportBody = z.object({
    category: z.enum(['audio', 'video', 'screen', 'connection', 'captions', 'other']),
    description: z.string().trim().min(1).max(2000),
    meetingCode: z.string().trim().max(30).regex(/^[A-Za-z0-9-]*$/).optional(),
    reporterName: z.string().trim().max(100).optional(),
    diagnostics: z.record(z.string(), z.unknown()).optional(),
});
app.post('/api/meetings/problem-reports', express.json({ limit: '24kb' }), async (req, res) => {
    const parsed = problemReportBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Describe the problem in up to 2000 characters.' });
    const { category, description, meetingCode, reporterName, diagnostics } = parsed.data;
    const diag = JSON.stringify(diagnostics || {});
    if (diag.length > 16000) return res.status(413).json({ error: 'Technical details are too large.' });
    const id = uuidv4();
    logger.warn({ event: 'problem_report', id, category, meetingCode }, 'Problem reported from a meeting');
    try {
        await pool.query(
            `INSERT INTO problem_reports (id, meeting_code, category, description, reporter_name, diagnostics) VALUES ($1, $2, $3, $4, $5, $6)`,
            [id, meetingCode ? meetingCode.toUpperCase() : null, category, description, reporterName || null, diag],
        );
        res.status(201).json({ id });
    } catch (err: any) {
        logger.error({ err: err.message, id }, 'Problem report not stored');
        res.status(503).json({ error: 'Your report could not be saved right now. Download it and send it to support instead.' });
    }
});

// Signaling reports that the host started or ended the meeting (service-to-service only).
app.post('/api/internal/meetings/:code/end', endHostedMeeting(pool));

app.post('/api/internal/meetings/:code/status', express.json(), async (req, res) => {
    try {
        jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), serviceSecret('MEETING_POLICY_SECRET'), { algorithms: ['HS256'], audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', maxAge: 30 });
    } catch { return res.status(401).json({ error: 'Invalid service authentication' }); }
    const status = req.body?.status;
    if (status !== 'active' && status !== 'ended') return res.status(400).json({ error: 'status must be active or ended' });
    try {
        const result = await pool.query('SELECT public.qsvc_set_meeting_live_status($1, $2) AS updated', [String(req.params.code).toUpperCase(), status]);
        res.json({ updated: !!result.rows[0]?.updated });
    } catch (err: any) {
        logger.warn('Live status not recorded: ' + err.message);
        res.status(503).json({ error: 'Meeting storage unavailable' });
    }
});

app.post('/api/internal/meetings/:code/e2ee', express.json(), async (req, res) => {
    try {
        jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), serviceSecret('MEETING_POLICY_SECRET'), { algorithms: ['HS256'], audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', maxAge: 30 });
    } catch { return res.status(401).json({ error: 'Invalid service authentication' }); }
    const body = z.object({ required: z.literal(false) }).strict().safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'required must be false' });
    const code = String(req.params.code).toUpperCase();
    try {
        const result = await pool.query('SELECT public.qsvc_set_meeting_e2ee($1, $2) AS updated', [code, body.data.required]);
        res.json({ updated: !!result.rows[0]?.updated });
    } catch (err: any) {
        if (err?.code === '42883') {
            logger.warn('qsvc_set_meeting_e2ee function missing; run migration 051_disable_e2ee_setting.sql');
            return res.json({ updated: false });
        }
        logger.warn('Meeting E2EE update not recorded: ' + err?.message);
        res.status(503).json({ error: 'Meeting storage unavailable' });
    }
});

const SECURITY_AUDIT_EVENTS = [
    'e2ee_disabled',
    'live_stream_started',
    'live_stream_stopped',
    'cloud_recording_started',
    'cloud_recording_stopped',
    'room_bridge_enabled',
    'server_asr_started',
] as const;

app.post('/api/internal/meetings/:code/security-audit', express.json(), async (req, res) => {
    try {
        jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), serviceSecret('MEETING_POLICY_SECRET'), { algorithms: ['HS256'], audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', maxAge: 30 });
    } catch { return res.status(401).json({ error: 'Invalid service authentication' }); }
    const body = z.object({
        actorUserId: z.string().max(128).optional().nullable(),
        eventType: z.enum(SECURITY_AUDIT_EVENTS),
        details: z.record(z.string(), z.unknown()).optional(),
    }).strict().safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'Invalid security audit event' });
    const code = String(req.params.code).toUpperCase().trim();
    if (!/^[A-Z0-9-]{4,64}$/.test(code)) return res.status(400).json({ error: 'Invalid meeting code' });
    try {
        const result = await pool.query(
            'SELECT public.qsvc_record_meeting_security_audit($1, $2, $3, $4::jsonb) AS recorded',
            [code, body.data.actorUserId || '', body.data.eventType, JSON.stringify(body.data.details || {})],
        );
        return res.json({ recorded: !!result.rows[0]?.recorded });
    } catch (err: any) {
        if (err?.code === '42883' || err?.code === '42P01') {
            logger.warn('meeting_security_audit schema missing; run migration 054_meeting_security_audit.sql');
            return res.json({ recorded: false });
        }
        logger.warn('Security audit event not recorded: ' + err?.message);
        return res.status(503).json({ error: 'Meeting storage unavailable' });
    }
});

async function verifyOptionalAuthUser(authHeader: string | undefined): Promise<AuthPayload | null> {
    if (!authHeader?.startsWith('Bearer ')) return null;
    try {
        const response = await fetch(`${AUTH_URL}/api/auth/verify`, {
            headers: {
                Authorization: authHeader,
                'x-qsvc-service-token': jwt.sign({}, serviceSecret('INTERNAL_AUTH_SECRET'), {
                    audience: 'qsvc-auth-verify',
                    issuer: 'qsvc-internal',
                    expiresIn: 30,
                }),
            },
            signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) return null;
        const data = (await response.json()) as { valid?: boolean; payload?: AuthPayload };
        return data?.valid && data?.payload?.sub ? data.payload : null;
    } catch {
        return null;
    }
}

// Signaling checks guest token or user invitation (service-to-service only).
app.post('/api/internal/meetings/:code/verify-access', express.json(), async (req, res) => {
    try {
        jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), serviceSecret('MEETING_POLICY_SECRET'), { algorithms: ['HS256'], audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', maxAge: 30 });
    } catch { return res.status(401).json({ error: 'Invalid service authentication' }); }

    const code = String(req.params.code).toUpperCase().trim();
    const { userId, userEmail, userTenantId, guestToken, inviteToken, inviteAccess } = req.body || {};
    const validUuid = typeof userId === 'string' && z.string().uuid().safeParse(userId).success ? userId : null;
    const cleanEmail = typeof userEmail === 'string' && userEmail.trim() ? userEmail.trim().toLowerCase() : null;

    try {
        // 1. Check guest token
        if (guestToken && typeof guestToken === 'string') {
            const tokenHash = crypto.createHash('sha256').update(guestToken.trim()).digest('hex');
            const result = await rawPool.query('SELECT * FROM public.qsvc_validate_guest_token($1, $2)', [code, tokenHash]);
            const row = result.rows[0];
            if (row && row.valid) {
                const consumed = await rawPool.query('SELECT public.qsvc_increment_guest_token_use($1) AS used', [row.token_id]);
                if (consumed.rows[0]?.used !== true) return res.json({ valid: false });
                return res.json({ valid: true, isGuest: true, isInvited: true, isExternal: true, role: 'participant' });
            }
        }

        // 2. Check explicit invitation (userId, email, or personal external inviteAccess token; across tenants)
        const accessHash = hashInviteAccessToken(inviteAccess);
        const invResult = await rawPool.query(
            `SELECT * FROM public.qsvc_verify_meeting_invitation_access($1, $2, $3, $4)`,
            [code, validUuid, cleanEmail, accessHash],
        );
        if (invResult.rows.length > 0) {
            const inv = invResult.rows[0];
            const crossTenant = Boolean(typeof userTenantId === 'string' && inv.meeting_tenant_id && userTenantId !== inv.meeting_tenant_id);
            return res.json({
                valid: true,
                isGuest: false,
                isInvited: true,
                isExternal: Boolean(inv.is_external || crossTenant),
                email: inv.invitee_email || cleanEmail || undefined,
                role: inv.assigned_role || 'participant',
            });
        }

        // 3. Check HMAC inviteToken + compare meeting tenant
        const tenantRow = await rawPool.query('SELECT public.qsvc_meeting_tenant_id($1) AS tenant_id', [code]);
        const meetingTenantId = tenantRow.rows[0]?.tenant_id || null;
        const crossTenant = Boolean(typeof userTenantId === 'string' && meetingTenantId && userTenantId !== meetingTenantId);
        if (inviteToken && typeof inviteToken === 'string' && meetingInvitation.verifyMeetingInviteToken(code, inviteToken)) {
            return res.json({
                valid: true,
                isGuest: !validUuid,
                isInvited: true,
                isExternal: !validUuid || crossTenant,
                role: 'participant',
            });
        }

        return res.json({
            valid: false,
            isGuest: false,
            isInvited: false,
            isExternal: crossTenant,
            role: 'participant',
        });
    } catch (err: any) {
        logger.warn('Error in verify-access: ' + err.message);
        res.status(503).json({ error: 'Access verification unavailable' });
    }
});

// Only signaling can record attendance, after the authenticated participant enters the room.
app.post('/api/internal/meetings/:code/attendance', async (req, res) => {
    try {
        jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), serviceSecret('MEETING_POLICY_SECRET'), { algorithms: ['HS256'], audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', maxAge: 30 });
    } catch { return res.status(401).json({ error: 'Invalid service authentication' }); }
    const input = z.object({ userId: z.string().uuid(), tenantId: z.string().uuid(), displayName: z.string().min(1).max(255) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Invalid attendance' });
    const { userId, tenantId, displayName } = input.data;
    try {
        await pool.runWithTenant(tenantId, () => pool.query(
            `INSERT INTO meeting_participants (meeting_id, user_id, display_name)
             SELECT meetings.id, users.id, $4 FROM meetings
             JOIN users ON users.id = $3 AND users.tenant_id = meetings.tenant_id
             WHERE meetings.meeting_code = $1 AND meetings.tenant_id = $2
             ON CONFLICT (meeting_id, user_id) DO NOTHING`,
            [String(req.params.code).toUpperCase(), tenantId, userId, displayName],
        ));
        res.sendStatus(204);
    } catch (error) {
        logger.error(error, 'Could not record meeting attendance');
        res.sendStatus(503);
    }
});

// Signaling stores a host-enabled transcript (service-to-service only). Idempotent per segment.
app.post('/api/internal/meetings/:code/transcript', express.json({ limit: '2mb' }), async (req, res) => {
    try {
        jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), serviceSecret('MEETING_POLICY_SECRET'), { algorithms: ['HS256'], audience: 'qsvc-meeting-policy', issuer: 'qsvc-internal', maxAge: 30 });
    } catch { return res.status(401).json({ error: 'Invalid service authentication' }); }
    const parsed = transcriptBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid transcript' });
    const code = String(req.params.code).toUpperCase().slice(0, 30);
    const { startedAt, segments, minutes, summary } = parsed.data;
    try {
        const tenant = await rawPool.query('SELECT public.qsvc_tenant_id_by_meeting_code($1) AS tenant_id', [code]);
        if (!tenant.rows[0]?.tenant_id) return res.status(404).json({ error: 'Meeting not found' });
        await pool.runWithTenant(tenant.rows[0].tenant_id, async () => {
            await pool.query(
                `INSERT INTO meeting_transcripts (meeting_code, started_at, minutes, executive_summary) VALUES ($1, $2, $3, $4)
                 ON CONFLICT (meeting_code, started_at) DO UPDATE SET minutes = COALESCE(EXCLUDED.minutes, meeting_transcripts.minutes), executive_summary = COALESCE(EXCLUDED.executive_summary, meeting_transcripts.executive_summary), updated_at = NOW()`,
                [code, startedAt, minutes ?? null, summary ?? null],
            );
            if (segments.length) await pool.query(
                    `INSERT INTO meeting_transcript_segments (meeting_code, segment_id, started_at, speaker, language, text, spoken_at)
                     SELECT $1, s.id, $2, s.speaker, s.language, s.text, to_timestamp(s.ts / 1000.0)
                     FROM jsonb_to_recordset($3::jsonb) AS s(id text, speaker text, language text, text text, ts bigint)
                     ON CONFLICT (meeting_code, segment_id) DO NOTHING`,
                    [code, startedAt, JSON.stringify(segments.map(segment => ({ id: segment.id, speaker: segment.speaker, language: segment.language, text: segment.text, ts: segment.timestamp })))],
                );
        });
        res.json({ stored: segments.length });
    } catch (err: any) {
        logger.warn('Transcript not stored: ' + err.message);
        res.status(503).json({ error: 'Transcript storage unavailable' });
    }
});

// The meeting's host downloads saved transcripts and minutes: ?format=json (default) | txt | srt
app.get('/api/meetings/code/:code/transcript', meetingCodeLookupLimit, authMiddleware, async (req, res) => {
    const user = (req as any).user as AuthPayload;
    const code = String(req.params.code).toUpperCase().slice(0, 30);
    try {
        const meeting = await pool.query('SELECT host_id FROM public.qsvc_meeting_by_code($1)', [code]);
        if (!meeting.rows.length) return res.status(404).json({ error: 'Meeting not found' });
        if (meeting.rows[0].host_id !== user.sub && user.role !== 'admin') return res.status(403).json({ error: 'Only the meeting host can open its transcript' });
        if (req.query.format === 'summary') return res.sendStatus(404);
        const limitValue = Number(req.query.limit);
        const limit = Number.isInteger(limitValue) && limitValue > 0 ? Math.min(limitValue, 1000) : 500;
        let cursor: { at: string; id: string } | null = null;
        if (typeof req.query.cursor === 'string') {
            try {
                const value = JSON.parse(Buffer.from(req.query.cursor, 'base64url').toString('utf8'));
                if (!value || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at)) || typeof value.id !== 'string' || value.id.length > 200) throw new Error();
                cursor = { at: value.at, id: value.id };
            } catch { return res.status(400).json({ error: 'Invalid transcript cursor' }); }
        }
        const [sessions, rows] = await Promise.all([
            pool.query('SELECT started_at, minutes FROM meeting_transcripts WHERE meeting_code = $1 AND started_at >= NOW() - INTERVAL \'90 days\' ORDER BY started_at DESC LIMIT 100', [code]),
            cursor
                ? pool.query("SELECT segment_id, speaker, language, text, spoken_at FROM meeting_transcript_segments WHERE meeting_code = $1 AND spoken_at >= NOW() - INTERVAL '90 days' AND (spoken_at, segment_id) > ($2::timestamptz, $3::text) ORDER BY spoken_at, segment_id LIMIT $4", [code, cursor.at, cursor.id, limit + 1])
                : pool.query("SELECT segment_id, speaker, language, text, spoken_at FROM meeting_transcript_segments WHERE meeting_code = $1 AND spoken_at >= NOW() - INTERVAL '90 days' ORDER BY spoken_at, segment_id LIMIT $2", [code, limit + 1]),
        ]);
        const segments = rows.rows.slice(0, limit);
        const recentMinutes = sessions.rows.find((row: any) => row.minutes)?.minutes || null;
        const jsonPage = (nextCursor: string | null = null) => ({ meetingCode: code, minutes: recentMinutes, sessions: sessions.rows.map((row: any) => ({ startedAt: row.started_at })), segments: segments.map((row: any) => ({ id: row.segment_id, speaker: row.speaker, language: row.language, text: row.text, spokenAt: row.spoken_at })), nextCursor });
        const responseBytes = () => {
            if (req.query.format === 'txt') return Buffer.byteLength(transcriptAsText(segments, recentMinutes));
            if (req.query.format === 'srt') return Buffer.byteLength(transcriptAsSrt(segments));
            const hasMore = rows.rows.length > segments.length;
            const last = segments[segments.length - 1];
            const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({ at: new Date(last.spoken_at).toISOString(), id: last.segment_id })).toString('base64url') : null;
            return Buffer.byteLength(JSON.stringify(jsonPage(nextCursor)));
        };
        while (segments.length > 1 && responseBytes() > 1_048_576) segments.pop();
        if (responseBytes() > 1_048_576) return res.status(413).json({ error: 'Transcript page exceeds the 1 MiB export limit. Request a smaller page.' });
        const hasMore = rows.rows.length > segments.length;
        const last = segments[segments.length - 1];
        const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({ at: new Date(last.spoken_at).toISOString(), id: last.segment_id })).toString('base64url') : null;
        res.setHeader('Cache-Control', 'no-store');
        if (nextCursor) res.setHeader('X-Transcript-Next-Cursor', nextCursor);
        res.setHeader('X-Transcript-Truncated', String(hasMore));
        const format = String(req.query.format || 'json');
        if (format === 'txt') { res.type('text/plain; charset=utf-8').setHeader('Content-Disposition', `attachment; filename="${code}-transcript.txt"`); return res.send(transcriptAsText(segments, recentMinutes)); }
        if (format === 'srt') { res.type('application/x-subrip; charset=utf-8').setHeader('Content-Disposition', `attachment; filename="${code}.srt"`); return res.send(transcriptAsSrt(segments)); }
        res.json(jsonPage(nextCursor));
    } catch (err: any) {
        logger.warn('Transcript not read: ' + err.message);
        res.status(503).json({ error: 'Transcript storage unavailable' });
    }
});

app.get('/api/meetings/code/:code', meetingCodeLookupLimit, async (req, res, next) => {
    if (req.headers.authorization) return next();
    // Existing desktop clients check that a code exists before opening the join page.
    try {
        const result = await pool.query('SELECT status FROM public.qsvc_meeting_by_code($1)', [String(req.params.code).toUpperCase()]);
        res.setHeader('Cache-Control', 'no-store');
        if (!result.rows.length) return res.status(404).json({ error: 'Meeting not found' });
        return res.json({ status: result.rows[0].status });
    } catch (error) {
        logger.error(error, 'Failed to check meeting code');
        return res.status(503).json({ error: 'Meeting lookup temporarily unavailable' });
    }
}, authMiddleware, async (req, res) => {
    try {
        const user = (req as any).user as AuthPayload;
        const result = await pool.query(
            `SELECT meetings.*, users.display_name AS host_name FROM meetings
             LEFT JOIN users ON users.id = meetings.host_id AND users.tenant_id = meetings.tenant_id
             WHERE meetings.meeting_code = $1 AND meetings.tenant_id = $2
                 AND ($4::boolean OR ${personalMeetingVisibility('$3')} OR ${delegatedMeetingAccess('$3')})`,
            [String(req.params.code).toUpperCase(), user.tenantId, user.sub, canViewOrganisationMeetings(user.role)]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Meeting not found' });
        }

        const m = result.rows[0];
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            id: m.id,
            meetingCode: m.meeting_code,
            title: m.title,
            hostId: m.host_id,
            hostName: m.host_name,
            type: m.type,
            status: m.status,
            scheduledStart: m.scheduled_start,
            scheduledEnd: m.scheduled_end,
            settings: Object.fromEntries(Object.entries(m.settings || {}).filter(([key]) => key !== 'password')),
            createdAt: m.created_at,
        });
    } catch (err: any) {
        logger.error(err, 'Failed to get meeting');
        res.status(500).json({ error: 'Failed to get meeting' });
    }
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// INVITATIONS & GUEST TOKENS (Phase 2)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

app.get('/api/meetings/invitations/unsubscribe', meetingCodeLookupLimit, async (req, res) => {
    const out = await unsubscribeExternalEmail({ rawPool, token: req.query.token, reason: 'unsubscribe_link' }).catch(() => ({ ok: false }));
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/html; charset=utf-8');
    if (!out.ok) {
        return res.status(400).send('<!DOCTYPE html><html><body style="font-family:sans-serif;background:#0d141d;color:#edf5fa;padding:32px;"><h2>Invalid unsubscribe link</h2><p>This unsubscribe link could not be verified.</p></body></html>');
    }
    return res.status(200).send('<!DOCTYPE html><html><body style="font-family:sans-serif;background:#0d141d;color:#edf5fa;padding:32px;"><h2>Unsubscribed from QS-VC external invitations</h2><p>You will no longer receive external meeting invitation emails at this address.</p></body></html>');
});

app.post('/api/meetings/invitations/unsubscribe', meetingCodeLookupLimit, express.urlencoded({ extended: false }), async (req, res) => {
    const rawToken = req.query.token ?? (req.body as Record<string, unknown> | undefined)?.token;
    const out = await unsubscribeExternalEmail({ rawPool, token: rawToken, reason: 'one_click' }).catch(() => ({ ok: false }));
    res.setHeader('Cache-Control', 'no-store');
    if (!out.ok) return res.status(400).json({ error: 'Invalid unsubscribe token' });
    return res.status(200).json({ unsubscribed: true });
});

// Invite internal members and/or external email addresses to a meeting
app.post('/api/meetings/:code/invitations', authMiddleware, validateBody(inviteMembersBody), async (req, res) => {
    try {
        const user = (req as any).user as AuthPayload;
        const code = String(req.params.code).toUpperCase().trim();
        const { inviteeUserIds, inviteeEmails, invitees, assignedRole } = req.body as z.infer<typeof inviteMembersBody>;

        const meetingResult = await pool.query(
            `SELECT id, title, host_id, tenant_id, scheduled_start, scheduled_end, settings FROM meetings WHERE meeting_code = $1 AND tenant_id = $2`,
            [code, user.tenantId]
        );
        if (!meetingResult.rows.length) return res.status(404).json({ error: 'Meeting not found' });
        const meeting = meetingResult.rows[0];

        if (meeting.host_id !== user.sub && user.role !== 'admin') {
            return res.status(403).json({ error: 'Only the meeting host or administrator can invite participants' });
        }

        const result = await createAndSendMeetingInvitations({
            pool,
            rawPool,
            meeting: {
                id: meeting.id,
                tenantId: meeting.tenant_id,
                meetingCode: code,
                title: meeting.title || 'QS-VC Meeting',
                hostId: meeting.host_id,
                scheduledStart: meeting.scheduled_start,
                scheduledEnd: meeting.scheduled_end,
                meetingKind: normalizeMeetingSettings(meeting.settings).meetingKind,
            },
            inviter: user,
            inviteeUserIds,
            inviteeEmails,
            invitees,
            defaultRole: assignedRole,
        });

        if (!result.invitations.length) {
            return res.status(400).json({ error: 'No valid recipients to invite (you cannot invite the meeting host).' });
        }

        res.status(201).json({
            created: result.invitations.length,
            invitations: result.invitations,
            emailDelivery: result.emailSummary,
            emailStatus: result.emailDelivery,
        });
    } catch (err: any) {
        logger.error(err, 'Failed to create meeting invitations');
        res.status(500).json({ error: 'Failed to create invitations' });
    }
});

// Resend SMTP email invitation to a pending or awaiting recipient
app.post('/api/meetings/:code/invitations/:id/resend', authMiddleware, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'Invalid invitation ID' });
    try {
        const user = (req as any).user as AuthPayload;
        const code = String(req.params.code).toUpperCase().trim();
        const meetingResult = await pool.query(
            `SELECT id, title, host_id, tenant_id, scheduled_start, scheduled_end, settings FROM meetings WHERE meeting_code = $1 AND tenant_id = $2`,
            [code, user.tenantId]
        );
        if (!meetingResult.rows.length) return res.status(404).json({ error: 'Meeting not found' });
        const meeting = meetingResult.rows[0];
        if (meeting.host_id !== user.sub && user.role !== 'admin') {
            return res.status(403).json({ error: 'Only the meeting host or administrator can resend invitations' });
        }
        const out = await resendMeetingInvitationEmail({
            pool,
            rawPool,
            meeting: {
                id: meeting.id,
                tenantId: meeting.tenant_id,
                meetingCode: code,
                title: meeting.title || 'QS-VC Meeting',
                hostId: meeting.host_id,
                scheduledStart: meeting.scheduled_start,
                scheduledEnd: meeting.scheduled_end,
                meetingKind: normalizeMeetingSettings(meeting.settings).meetingKind,
            },
            invitationId: id.data,
            inviterName: user.displayName || 'The host',
        });
        if (!out.found) return res.status(404).json({ error: 'Invitation not found' });
        res.json({ resent: true, emailStatus: out.emailDelivery, ...(out.unsubscribed ? { unsubscribed: true } : {}) });
    } catch (err: any) {
        logger.error(err, 'Failed to resend invitation email');
        res.status(500).json({ error: 'Failed to resend invitation' });
    }
});

// List invitations & response statuses for a meeting (host/admin or admitted room participants with rosterToken)
app.get('/api/meetings/:code/invitations', async (req, res) => {
    try {
        const code = String(req.params.code).toUpperCase().trim();
        const rosterToken = String(req.headers['x-qsvc-roster-token'] || req.query.rosterToken || '').trim();
        const hasValidRosterToken = Boolean(rosterToken && meetingInvitation.verifyMeetingRosterToken(code, rosterToken));
        const user = await verifyOptionalAuthUser(req.headers.authorization);

        if (!user && !hasValidRosterToken) {
            return res.status(401).json({ error: 'No authorization or room session token provided', invitations: [] });
        }

        const [meetingTenantRes, rowsRes] = await Promise.all([
            rawPool.query(`SELECT * FROM public.qsvc_meeting_by_code($1)`, [code]),
            rawPool.query(`SELECT * FROM public.qsvc_list_meeting_invitations_by_code($1)`, [code]),
        ]);

        if (!meetingTenantRes.rows.length) {
            return res.json({ invitations: [], canManage: false });
        }
        const meetingRow = meetingTenantRes.rows[0];
        const meetingTenantId = rowsRes.rows[0]?.meeting_tenant_id
            ?? (await rawPool.query('SELECT public.qsvc_meeting_tenant_id($1) AS tenant_id', [code])).rows[0]?.tenant_id;

        const isHost = Boolean(user && meetingRow.host_id === user.sub);
        const isTenantAdmin = Boolean(user && user.role === 'admin' && meetingTenantId && user.tenantId === meetingTenantId);
        const isSameTenant = Boolean(user && meetingTenantId && user.tenantId === meetingTenantId);
        const isInvitedViewer = Boolean(user && rowsRes.rows.some(r =>
            r.invitee_user_id === user.sub || (user.email && r.email && r.email.toLowerCase() === user.email.toLowerCase())
        ));

        if (!isHost && !isTenantAdmin && !isSameTenant && !isInvitedViewer && !hasValidRosterToken) {
            return res.status(403).json({ error: 'You are not authorized to view invitations for this meeting', invitations: [] });
        }

        const invitations = rowsRes.rows.map((r: any) => ({
            id: r.id,
            userId: r.invitee_user_id,
            inviteeUserId: r.invitee_user_id,
            displayName: r.display_name,
            email: r.email,
            inviteType: r.invite_type || (r.is_external ? 'external' : 'member'),
            assignedRole: r.assigned_role,
            status: r.status,
            isExternal: Boolean(r.is_external),
            createdAt: r.created_at,
            respondedAt: r.responded_at,
        }));

        res.setHeader('Cache-Control', 'no-store');
        res.json({ invitations, canManage: isHost || isTenantAdmin });
    } catch (err: any) {
        logger.error(err, 'Failed to list invitations');
        res.status(500).json({ error: 'Failed to list invitations', invitations: [] });
    }
});

// Remove an unaccepted or declined invitation and its related notification.
app.delete('/api/meetings/:code/invitations/:id', authMiddleware, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'Invalid invitation ID' });
    const user = (req as any).user as AuthPayload;
    const code = String(req.params.code).toUpperCase().trim();
    try {
        const result = await pool.query(
            `DELETE FROM meeting_invitations i USING meetings m
             WHERE i.id = $1 AND i.tenant_id = $2 AND i.meeting_id = m.id AND m.tenant_id = $2
               AND m.meeting_code = $3 AND (m.host_id = $4 OR $5) AND i.invitation_status IN ('pending', 'declined', 'revoked')
             RETURNING i.id`,
            [id.data, user.tenantId, code, user.sub, user.role === 'admin'],
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Removable invitation not found' });
        res.sendStatus(204);
    } catch (error) {
        logger.error(error, 'Failed to remove meeting invitation');
        res.status(500).json({ error: 'Failed to remove meeting invitation' });
    }
});

// Update invitation status (accept / decline / revoke — supports cross-tenant email & account invitees)
app.patch('/api/meetings/:code/invitations/:id', authMiddleware, validateBody(updateInvitationBody), async (req, res) => {
    const inviteIdParsed = z.string().uuid().safeParse(req.params.id);
    if (!inviteIdParsed.success) return res.status(400).json({ error: 'Invalid invitation ID' });
    try {
        const user = (req as any).user as AuthPayload;
        const { action } = req.body;
        const code = String(req.params.code).toUpperCase().trim();
        const inviteId = inviteIdParsed.data;

        if (action === 'revoke') {
            const invResult = await pool.query(
                `SELECT i.id, m.host_id
                 FROM meeting_invitations i
                 JOIN meetings m ON m.id = i.meeting_id
                 WHERE i.id = $1 AND i.tenant_id = $2 AND m.meeting_code = $3`,
                [inviteId, user.tenantId, code]
            );
            if (!invResult.rows.length) return res.status(404).json({ error: 'Invitation not found' });
            if (invResult.rows[0].host_id !== user.sub && user.role !== 'admin') {
                return res.status(403).json({ error: 'Only the meeting host can revoke an invitation' });
            }
            await pool.query(
                `UPDATE meeting_invitations SET invitation_status = 'revoked', revoked_at = NOW() WHERE id = $1`,
                [inviteId]
            );
            return res.json({ updated: true, status: 'revoked' });
        }

        const respRes = await rawPool.query(
            `SELECT * FROM public.qsvc_respond_meeting_invitation($1, $2, $3, $4, $5)`,
            [code, inviteId, user.sub, user.email || null, action]
        );
        const outcome = respRes.rows[0];
        if (!outcome || !outcome.found) return res.status(404).json({ error: 'Invitation not found' });
        if (!outcome.allowed) return res.status(403).json({ error: 'You can only respond to your own invitations' });
        if (outcome.current_status === 'revoked') {
            return res.status(400).json({ error: 'This invitation has been revoked by the host' });
        }

        res.json({ updated: true, status: outcome.next_status });
    } catch (err: any) {
        logger.error(err, 'Failed to update invitation');
        res.status(500).json({ error: 'Failed to update invitation' });
    }
});

// Generate cryptographically secure guest access token (hash stored in DB)
app.post('/api/meetings/:code/guest-tokens', authMiddleware, validateBody(createGuestTokenBody), async (req, res) => {
    try {
        const user = (req as any).user as AuthPayload;
        const code = String(req.params.code).toUpperCase().trim();
        const { expiresInHours, maxUses } = req.body;

        const meetingResult = await pool.query(
            `SELECT id, host_id, tenant_id FROM meetings WHERE meeting_code = $1 AND tenant_id = $2`,
            [code, user.tenantId]
        );
        if (!meetingResult.rows.length) return res.status(404).json({ error: 'Meeting not found' });
        const meeting = meetingResult.rows[0];

        if (meeting.host_id !== user.sub && user.role !== 'admin') {
            return res.status(403).json({ error: 'Only the meeting host can generate guest links' });
        }

        const rawToken = crypto.randomBytes(24).toString('base64url');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const id = uuidv4();
        const WEB_URL = (process.env.WEB_URL || 'https://qs-vc.vercel.app').replace(/\/$/, '');

        const expiresAt = new Date(Date.now() + expiresInHours * 3600 * 1000).toISOString();

        await pool.query(
            `INSERT INTO guest_access_tokens (id, meeting_id, tenant_id, token_hash, created_by, expires_at, max_uses)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [id, meeting.id, user.tenantId, tokenHash, user.sub, expiresAt, maxUses]
        );

        const guestUrl = `${WEB_URL}/meeting/${code}/preview?guest=${rawToken}`;
        res.status(201).json({
            id,
            guestToken: rawToken,
            guestUrl,
            expiresAt,
            maxUses,
            usageCount: 0,
        });
    } catch (err: any) {
        logger.error(err, 'Failed to create guest access token');
        res.status(500).json({ error: 'Failed to create guest access token' });
    }
});

// List guest tokens for meeting (host/admin)
app.get('/api/meetings/:code/guest-tokens', authMiddleware, async (req, res) => {
    try {
        const user = (req as any).user as AuthPayload;
        const code = String(req.params.code).toUpperCase().trim();

        const meetingResult = await pool.query(
            `SELECT id, host_id FROM meetings WHERE meeting_code = $1 AND tenant_id = $2`,
            [code, user.tenantId]
        );
        if (!meetingResult.rows.length) return res.json({ guestTokens: [] });
        const meeting = meetingResult.rows[0];

        if (meeting.host_id !== user.sub && user.role !== 'admin') {
            return res.status(403).json({ error: 'Only the meeting host can view guest links' });
        }

        const result = await pool.query(
            `SELECT id, expires_at AS "expiresAt", revoked_at AS "revokedAt",
                    max_uses AS "maxUses", usage_count AS "usageCount", created_at AS "createdAt",
                    webinar_registration_id IS NOT NULL AS "registrationLink"
             FROM guest_access_tokens
             WHERE meeting_id = $1 AND tenant_id = $2
             ORDER BY created_at DESC`,
            [meeting.id, user.tenantId]
        );

        res.json({ guestTokens: result.rows });
    } catch (err: any) {
        logger.error(err, 'Failed to list guest tokens');
        res.status(500).json({ error: 'Failed to list guest tokens', guestTokens: [] });
    }
});

// Revoke a guest access token
app.delete('/api/meetings/:code/guest-tokens/:id', authMiddleware, async (req, res) => {
    try {
        const user = (req as any).user as AuthPayload;
        const code = String(req.params.code).toUpperCase().trim();
        const tokenId = req.params.id;

        const meetingResult = await pool.query(
            `SELECT id, host_id FROM meetings WHERE meeting_code = $1 AND tenant_id = $2`,
            [code, user.tenantId]
        );
        if (!meetingResult.rows.length) return res.status(404).json({ error: 'Meeting not found' });
        const meeting = meetingResult.rows[0];

        if (meeting.host_id !== user.sub && user.role !== 'admin') {
            return res.status(403).json({ error: 'Only the meeting host can revoke guest links' });
        }

        if (req.query.remove === 'true') {
            const id = z.string().uuid().safeParse(tokenId);
            if (!id.success) return res.status(400).json({ error: 'Invalid guest link ID' });
            const deleted = await pool.query(
                `DELETE FROM guest_access_tokens
                 WHERE id = $1 AND meeting_id = $2 AND tenant_id = $3 AND webinar_registration_id IS NULL
                 RETURNING id`,
                [id.data, meeting.id, user.tenantId],
            );
            if (!deleted.rows.length) return res.status(404).json({ error: 'Removable guest link not found' });
            return res.sendStatus(204);
        }

        await pool.query(
            `UPDATE guest_access_tokens SET revoked_at = NOW() WHERE id = $1 AND meeting_id = $2 AND tenant_id = $3`,
            [tokenId, meeting.id, user.tenantId]
        );

        res.json({ revoked: true });
    } catch (err: any) {
        logger.error(err, 'Failed to revoke guest token');
        res.status(500).json({ error: 'Failed to revoke guest token' });
    }
});

// In-app notifications & pending invitations for the logged-in user
app.get('/api/notifications', authMiddleware, async (req, res) => {
    try {
        const user = (req as any).user as AuthPayload;

        const [notifs, pendingInvites] = await Promise.all([
            pool.query(
                `SELECT n.id, n.notification_type AS "type", n.title, n.message, n.is_read AS "isRead",
                        n.related_meeting_id AS "meetingId", n.related_invitation_id AS "invitationId",
                        n.created_at AS "createdAt", m.meeting_code AS "meetingCode"
                 FROM user_notifications n
                 LEFT JOIN meetings m ON m.id = n.related_meeting_id
                 WHERE n.recipient_user_id = $1 AND n.tenant_id = $2
                 ORDER BY n.created_at DESC LIMIT 50`,
                [user.sub, user.tenantId]
            ),
            rawPool.query(
                `SELECT * FROM public.qsvc_pending_invitations_for_user($1, $2)`,
                [user.sub, user.email || null]
            ),
        ]);

        res.json({
            notifications: notifs.rows,
            pendingInvitations: pendingInvites.rows,
            unreadCount: notifs.rows.filter((n: any) => !n.isRead).length,
        });
    } catch (err: any) {
        logger.error(err, 'Failed to get notifications');
        res.status(500).json({ error: 'Failed to get notifications' });
    }
});

app.patch('/api/notifications/:id/read', authMiddleware, async (req, res) => {
    try {
        const user = (req as any).user as AuthPayload;
        await pool.query(
            `UPDATE user_notifications SET is_read = true WHERE id = $1 AND recipient_user_id = $2 AND tenant_id = $3`,
            [req.params.id, user.sub, user.tenantId]
        );
        res.json({ read: true });
    } catch (err: any) {
        logger.error(err, 'Failed to mark notification read');
        res.status(500).json({ error: 'Failed to update notification' });
    }
});

// Validate meeting access token (registered member, external invitee, guest token, or invite link)
app.post('/api/meetings/:code/validate-access', async (req, res) => {
    try {
        const code = String(req.params.code).toUpperCase().trim();
        const { guestToken, inviteToken, inviteAccess } = req.body || {};
        const user = await verifyOptionalAuthUser(req.headers.authorization);

        const meetingRes = await pool.query(`SELECT * FROM public.qsvc_meeting_by_code($1)`, [code]);
        if (!meetingRes.rows.length) return res.status(404).json({ error: 'Meeting not found' });
        const meeting = meetingRes.rows[0];

        // Keep the code-based join path available without revealing another tenant's details.
        const tenantAdmin = user?.role === 'admin' && await pool.runWithTenant(user.tenantId, async () => {
            const result = await pool.query('SELECT id FROM meetings WHERE id = $1 AND tenant_id = $2', [meeting.id, user.tenantId]);
            return Boolean(result.rows.length);
        });
        if (user && (user.sub === meeting.host_id || tenantAdmin)) {
            return res.json({
                authorized: true,
                accessType: 'host',
                role: 'host',
                isExternal: false,
                title: meeting.title,
                hostName: meeting.host_name,
                status: meeting.status,
            });
        }

        // 2. Registered or cross-tenant external invited member (userId, email, or personal inviteAccess)
        const accessHash = hashInviteAccessToken(inviteAccess);
        if (user || accessHash) {
            const invRes = await rawPool.query(
                `SELECT * FROM public.qsvc_verify_meeting_invitation_access($1, $2, $3, $4)`,
                [code, user?.sub || null, user?.email || null, accessHash]
            );
            if (invRes.rows.length > 0) {
                const inv = invRes.rows[0];
                const crossTenant = Boolean(user?.tenantId && inv.meeting_tenant_id && user.tenantId !== inv.meeting_tenant_id);
                return res.json({
                    authorized: true,
                    accessType: inv.is_external || crossTenant ? 'external_invited' : 'invited_member',
                    role: inv.assigned_role || 'participant',
                    isExternal: Boolean(inv.is_external || crossTenant),
                    title: meeting.title,
                    hostName: meeting.host_name,
                    status: meeting.status,
                });
            }
        }

        // 3. Guest Access Token (hashed check)
        if (guestToken && typeof guestToken === 'string') {
            const tokenHash = crypto.createHash('sha256').update(guestToken.trim()).digest('hex');
            const validateResult = await rawPool.query(
                `SELECT * FROM public.qsvc_validate_guest_token($1, $2)`,
                [code, tokenHash]
            );
            const row = validateResult.rows[0];
            if (row && row.valid) {
                return res.json({
                    authorized: true,
                    accessType: 'guest',
                    role: 'participant',
                    tokenId: row.token_id,
                    title: meeting.title,
                    hostName: meeting.host_name,
                    status: meeting.status,
                });
            }
            if (row && !row.valid) {
                return res.status(403).json({ authorized: false, error: row.reason || 'Invalid guest token' });
            }
        }

        // 4. HMAC invite token
        if (inviteToken && typeof inviteToken === 'string' && meetingInvitation.verifyMeetingInviteToken(code, inviteToken)) {
            return res.json({
                authorized: true,
                accessType: 'open',
                role: 'participant',
                title: meeting.title,
                hostName: meeting.host_name,
                status: meeting.status,
            });
        }

        return res.json({
            authorized: true,
            accessType: 'open',
            role: 'participant',
            status: meeting.status,
        });
    } catch (err: any) {
        logger.error(err, 'Failed to validate meeting access');
        res.status(500).json({ error: 'Failed to validate meeting access' });
    }
});

// Summarize meetings without returning links or participant data.
async function meetingAnalytics(req: Request, res: Response, hostOnly: boolean) {
    const user = (req as any).user as AuthPayload;
    if (!hostOnly && user.role !== 'admin') return res.status(403).json({ error: 'Administrator access is required' });

    const quarters = req.query.quarters ?? '4';
    if (typeof quarters !== 'string' || !/^(?:[1-9]|1[0-2])$/.test(quarters)) {
        return res.status(400).json({ error: 'Choose 1 to 12 quarters' });
    }

    try {
        const result = await pool.query(
            `WITH periods AS (
                SELECT period
                FROM generate_series(
                    date_trunc('quarter', NOW() AT TIME ZONE 'UTC') - ($2::int - 1) * INTERVAL '3 months',
                    date_trunc('quarter', NOW() AT TIME ZONE 'UTC'),
                    INTERVAL '3 months'
                ) AS series(period)
            ), by_status AS (
                SELECT status, count(*) AS count,
                       count(*) FILTER (WHERE scheduled_start IS NOT NULL) AS scheduled
                FROM meetings WHERE tenant_id = $1 AND ($3::uuid IS NULL OR host_id = $3)
                GROUP BY status
            ), by_quarter AS (
                SELECT date_trunc('quarter', created_at AT TIME ZONE 'UTC') AS period, count(*) AS count
                FROM meetings
                WHERE tenant_id = $1 AND ($3::uuid IS NULL OR host_id = $3)
                    AND created_at >= ((SELECT min(period) FROM periods) AT TIME ZONE 'UTC')
                GROUP BY 1
            )
            SELECT
                (SELECT json_build_object(
                    'links', COALESCE(sum(count), 0),
                    'scheduled', COALESCE(sum(scheduled), 0),
                    'active', COALESCE(sum(count) FILTER (WHERE status = 'active'), 0)
                ) FROM by_status) AS totals,
                COALESCE((SELECT json_agg(json_build_object('status', status, 'count', count) ORDER BY status)
                    FROM by_status), '[]'::json) AS statuses,
                (SELECT json_agg(json_build_object('quarter', to_char(periods.period, 'YYYY "Q"Q'),
                    'count', COALESCE(by_quarter.count, 0)) ORDER BY periods.period)
                    FROM periods LEFT JOIN by_quarter USING (period)) AS quarters`,
            [user.tenantId, Number(quarters), hostOnly ? user.sub : null],
        );
        res.set('Cache-Control', 'no-store').json(result.rows[0]);
    } catch (error) {
        logger.error(error, 'Failed to load meeting analytics');
        res.status(503).json({ error: 'Meeting analytics are temporarily unavailable' });
    }
}

app.get('/api/meetings/admin/analytics', authMiddleware, (req, res) => meetingAnalytics(req, res, false));
app.get('/api/meetings/admin/:code/security-audit', authMiddleware, async (req, res) => {
    const user = (req as express.Request & { user?: AuthPayload }).user;
    res.set('Cache-Control', 'no-store');
    if (!user || user.role !== 'admin') return res.sendStatus(403);
    const code = String(req.params.code || '').toUpperCase().trim();
    if (!/^[A-Z0-9-]{4,64}$/.test(code)) return res.status(400).json({ error: 'Invalid meeting code' });
    try {
        const result = await pool.query(
            `SELECT id, meeting_code AS "meetingCode", actor_user_id AS "actorUserId",
                    event_type AS "eventType", details, created_at AS "createdAt"
             FROM public.meeting_security_audit
             WHERE meeting_code = $1 AND tenant_id = $2
             ORDER BY created_at DESC
             LIMIT 100`,
            [code, user.tenantId],
        );
        return res.json({ events: result.rows });
    } catch (err: any) {
        if (err?.code === '42P01') return res.json({ events: [] });
        return res.status(503).json({ error: 'Security audit log is unavailable.' });
    }
});
app.get('/api/meetings/admin/room-devices', authMiddleware, async (req, res) => {
    const user = (req as express.Request & { user?: AuthPayload }).user;
    res.set('Cache-Control', 'no-store');
    if (!user || user.role !== 'admin') return res.sendStatus(403);
    const inventoryAccess = process.env.QSVC_DEPLOYMENT === 'onprem' && user.isPlatformAdmin === true;
    try {
        const result = await pool.query(
            `SELECT id, name, model, protocol, extension, enabled, CASE WHEN $2 THEN host(device_ip) END AS "deviceIp",
                    CASE WHEN $2 THEN dial_mode END AS "dialMode", CASE WHEN $2 THEN h323_alias END AS "h323Alias"
             FROM room_devices WHERE tenant_id = $1 ORDER BY name, id`,
            [user.tenantId, inventoryAccess],
        );
        return res.json({ devices: result.rows, canImport: inventoryAccess });
    } catch {
        return res.status(503).json({ error: 'The room device directory is unavailable.' });
    }
});

app.post('/api/meetings/admin/room-devices', authMiddleware, async (req, res) => {
    const user = (req as express.Request & { user?: AuthPayload }).user;
    res.set('Cache-Control', 'no-store');
    if (!user || user.role !== 'admin' || user.isPlatformAdmin !== true || process.env.QSVC_DEPLOYMENT !== 'onprem') return res.sendStatus(403);
    const parsed = roomDeviceImport.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Provide 1–100 distinct devices with names, numeric extensions of 3–10 digits, valid IP addresses, and destinations matching the selected dialing mode.' });
    try {
        const result = await pool.query(
            `INSERT INTO room_devices (tenant_id, name, model, extension, protocol, device_ip, dial_mode, h323_alias)
             SELECT $1, entry.name, entry.model, entry.extension,
                    CASE WHEN entry."dialMode" = 'h323-alias' THEN 'h323' ELSE 'sip' END,
                    entry."deviceIp"::inet, entry."dialMode", entry."h323Alias"
             FROM jsonb_to_recordset($2::jsonb) AS entry(name text, model text, extension text, "deviceIp" text, "dialMode" text, "h323Alias" text)
             RETURNING id`,
            [user.tenantId, JSON.stringify(parsed.data.devices)],
        );
        logger.info({ tenantId: user.tenantId, actorId: user.sub, count: result.rowCount }, 'Room device directory imported');
        return res.status(201).json({ imported: result.rowCount });
    } catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === '23505') {
            return res.status(409).json({ error: 'An extension is already assigned. No devices were imported.' });
        }
        return res.status(503).json({ error: 'The room device directory is unavailable.' });
    }
});

app.get('/api/meetings/schedule/quota', authMiddleware, async (req, res) => {
    const user = (req as any).user as AuthPayload;
    res.setHeader('Cache-Control', 'no-store');
    try {
        const quota = await getScheduleQuota(pool, user);
        return res.json({ ...quota, enforced: guestHostingEnabled });
    } catch (error) {
        logger.warn({ error }, 'Failed to read schedule quota');
        return res.status(503).json({ error: 'Schedule quota is temporarily unavailable.' });
    }
});

app.get('/api/meetings/me/analytics', authMiddleware, (req, res) => meetingAnalytics(req, res, true));

// List user's meetings
app.get('/api/meetings', authMiddleware, async (req, res) => {
    try {
        const user = (req as any).user as AuthPayload;
        const { status, type, limit, offset } = req.query;
        let range;
        try { range = meetingRange(req.query.start, req.query.end); }
        catch { return res.status(400).json({ error: 'Provide a valid start/end date range of up to 31 days.' }); }

        let query = `SELECT meetings.*, ${delegatedMeetingAccess('$2', true)} AS delegated_control
                     FROM meetings WHERE tenant_id = $1`;
        const params: any[] = [user.tenantId, user.sub];
        let idx = 3;
        // ?host=me lists only meetings the signed-in user created (their "Meetings I host" view).
        if (req.query.host === 'me') {
            query += ` AND host_id = $2`;
        } else if (!canViewOrganisationMeetings(user.role)) {
            query += ` AND (${personalMeetingVisibility('$2')} OR ${delegatedMeetingAccess('$2')})`;
        }

        if (range) {
            query += ` AND COALESCE(scheduled_start, created_at) >= $${idx++} AND COALESCE(scheduled_start, created_at) < $${idx++}`;
            params.push(range.start, range.end);
        }
        if (status) { query += ` AND status = $${idx++}`; params.push(status); }
        if (type) { query += ` AND type = $${idx++}`; params.push(type); }

        query += range
            ? ` ORDER BY COALESCE(scheduled_start, created_at) ASC, id ASC LIMIT $${idx++} OFFSET $${idx++}`
            : ` ORDER BY created_at DESC LIMIT $${idx++} OFFSET $${idx++}`;
        params.push(parseInt(limit as string) || 50, parseInt(offset as string) || 0);

        const result = await pool.query(query, params);

        res.setHeader('Cache-Control', 'no-store');
        res.json({
            visibility: canViewOrganisationMeetings(user.role) && req.query.host !== 'me' ? 'organisation' : 'personal',
            meetings: result.rows.map((m: any) => {
                const normalized = normalizeMeetingSettings(m.settings);
                return {
                    id: m.id,
                    meetingCode: m.meeting_code,
                    title: m.title,
                    type: m.type,
                    meetingKind: normalized.meetingKind,
                    e2eeRequired: m.settings?.e2eeRequired !== false,
                    recordingAllowed: m.settings?.recordingAllowed !== false,
                    chatEnabled: m.settings?.chatEnabled !== false,
                    screenShareEnabled: m.settings?.screenShareEnabled !== false,
                    maxParticipants: Number.isSafeInteger(m.settings?.maxParticipants) ? m.settings.maxParticipants : undefined,
                    description: typeof m.settings?.description === 'string' ? m.settings.description : undefined,
                    timezone: typeof m.settings?.timezone === 'string' ? m.settings.timezone : undefined,
                    status: m.status,
                    scheduledStart: m.scheduled_start,
                    scheduledEnd: m.scheduled_end,
                    actualStart: m.actual_start,
                    actualEnd: m.actual_end,
                    createdAt: m.created_at,
                    hostId: m.host_id,
                    isHost: m.host_id === user.sub,
                    canCancel: m.host_id === user.sub || user.role === 'admin' || m.delegated_control,
                    canEnd: m.host_id === user.sub || m.delegated_control,
                    ...(m.host_id === user.sub ? { inviteToken: createMeetingInviteToken(m.meeting_code) } : {}),
                };
            }),
            total: result.rowCount,
        });
    } catch (err: any) {
        logger.error(err, 'Failed to list meetings');
        res.status(500).json({ error: 'Failed to list meetings' });
    }
});

// Support both cancellation (legacy compatible) and rescheduling/updating scheduled meetings.
const editScheduleBody = editScheduleSchema(maxMeetingParticipants);
app.patch('/api/meetings/:id/schedule', authMiddleware, validateBody(editScheduleBody), async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'Invalid meeting ID' });
    const user = (req as any).user as AuthPayload;
    try {
        if (req.body.action === 'cancel') {
            const result = await pool.query(
                `UPDATE meetings SET status = 'cancelled', updated_at = NOW()
                 WHERE id = $1 AND tenant_id = $2 AND (host_id = $3 OR $4 OR ${delegatedMeetingAccess('$3', true)})
                     AND scheduled_start IS NOT NULL AND status IN ('waiting', 'cancelled')
                 RETURNING id, status, scheduled_start AS "scheduledStart", scheduled_end AS "scheduledEnd"`,
                [id.data, user.tenantId, user.sub, user.role === 'admin'],
            );
            if (!result.rows.length) return res.status(404).json({ error: 'Editable scheduled meeting not found' });
            return res.json(result.rows[0]);
        }

        const existingRes = await pool.query(
            `SELECT id, meeting_code, title, type, status, host_id, scheduled_start, scheduled_end, settings
             FROM meetings
             WHERE id = $1 AND tenant_id = $2 AND (host_id = $3 OR $4 OR ${delegatedMeetingAccess('$3', true)})
                 AND scheduled_start IS NOT NULL AND status = 'waiting'`,
            [id.data, user.tenantId, user.sub, user.role === 'admin'],
        );
        if (!existingRes.rows.length) {
            return res.status(404).json({ error: 'Editable scheduled meeting not found' });
        }
        const existing = existingRes.rows[0];
        const evaluated = evaluateScheduleUpdate({
            existing,
            patch: req.body,
            enforceWindow: !guestHostingEnabled,
        });
        if (!evaluated.ok) {
            return res.status(400).json({ error: evaluated.error });
        }
        const updatedRes = await pool.query(
            `UPDATE meetings
             SET title = $1, scheduled_start = $2, scheduled_end = $3, settings = $4::jsonb, updated_at = NOW()
             WHERE id = $5 AND tenant_id = $6 AND status = 'waiting'
             RETURNING id, meeting_code, title, type, status, host_id, scheduled_start, scheduled_end, settings`,
            [evaluated.title, evaluated.scheduledStart, evaluated.scheduledEnd, JSON.stringify(evaluated.settings), id.data, user.tenantId],
        );
        if (!updatedRes.rows.length) {
            return res.status(409).json({ error: 'This meeting can no longer be edited.' });
        }
        const row = updatedRes.rows[0];
        const normalized = normalizeMeetingSettings(row.settings);
        let inviteUpdate: { updated: number; emailDelivery: string; emailSummary: { sent: number; failed: number; disabled: number } } | undefined;
        if (evaluated.scheduleChanged && req.body.notifyInvitees !== false) {
            inviteUpdate = await notifyInviteesOfScheduleUpdate({
                pool,
                rawPool,
                meeting: {
                    id: row.id,
                    tenantId: user.tenantId,
                    meetingCode: row.meeting_code,
                    title: row.title,
                    description: typeof normalized.description === 'string' ? normalized.description : undefined,
                    hostId: row.host_id,
                    scheduledStart: row.scheduled_start,
                    scheduledEnd: row.scheduled_end,
                    meetingKind: normalized.meetingKind,
                },
                inviterName: user.displayName,
            });
        }
        res.setHeader('Cache-Control', 'no-store');
        return res.json({
            id: row.id,
            meetingCode: row.meeting_code,
            title: row.title,
            type: row.type,
            meetingKind: normalized.meetingKind,
            status: row.status,
            scheduledStart: row.scheduled_start,
            scheduledEnd: row.scheduled_end,
            e2eeRequired: row.settings?.e2eeRequired !== false,
            recordingAllowed: row.settings?.recordingAllowed !== false,
            chatEnabled: row.settings?.chatEnabled !== false,
            screenShareEnabled: row.settings?.screenShareEnabled !== false,
            maxParticipants: Number.isSafeInteger(row.settings?.maxParticipants) ? row.settings.maxParticipants : undefined,
            description: typeof row.settings?.description === 'string' ? row.settings.description : undefined,
            timezone: typeof row.settings?.timezone === 'string' ? row.settings.timezone : undefined,
            ...(row.host_id === user.sub ? { inviteToken: createMeetingInviteToken(row.meeting_code) } : {}),
            ...(inviteUpdate && inviteUpdate.updated > 0 ? { inviteUpdate } : {}),
        });
    } catch (error) {
        logger.error(error, 'Failed to edit scheduled meeting');
        res.status(500).json({ error: 'Failed to edit scheduled meeting' });
    }
});

// Download an RFC 5545 .ics calendar file for an accessible scheduled meeting.
app.get('/api/meetings/:id/calendar.ics', authMiddleware, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'Invalid meeting ID' });
    const user = (req as any).user as AuthPayload;
    try {
        const orgView = canViewOrganisationMeetings(user.role);
        const queryParams: unknown[] = [id.data, user.tenantId];
        if (!orgView) queryParams.push(user.sub);
        const result = await pool.query(
            `SELECT meetings.id, meetings.meeting_code, meetings.title, meetings.status,
                    meetings.host_id, meetings.scheduled_start, meetings.scheduled_end, meetings.settings
             FROM meetings
             WHERE meetings.id = $1 AND meetings.tenant_id = $2
               AND meetings.scheduled_start IS NOT NULL
               AND (${orgView ? 'TRUE' : `${personalMeetingVisibility('$3')} OR ${delegatedMeetingAccess('$3')}`})`,
            queryParams,
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Scheduled meeting not found' });
        const m = result.rows[0];
        const normalized = normalizeMeetingSettings(m.settings);
        const base = (process.env.WEB_URL || '').replace(/\/$/, '');
        const inviteToken = createMeetingInviteToken(m.meeting_code);
        const joinUrl = base ? `${base}/meeting/${encodeURIComponent(m.meeting_code)}/preview?invite=${encodeURIComponent(inviteToken)}` : '';
        const ics = buildMeetingIcs({
            meetingCode: m.meeting_code,
            title: m.title,
            description: typeof normalized.description === 'string' ? normalized.description : undefined,
            scheduledStart: m.scheduled_start,
            scheduledEnd: m.scheduled_end,
            joinUrl,
            meetingKind: normalized.meetingKind,
            method: m.status === 'cancelled' ? 'CANCEL' : 'PUBLISH',
            sequence: m.status === 'cancelled' ? 1 : 0,
        });
        if (!ics) return res.status(404).json({ error: 'Calendar entry unavailable' });
        const safeFile = String(m.meeting_code || 'qsvc-meeting').toLowerCase().replace(/[^a-z0-9_-]/g, '');
        res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${safeFile}.ics"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.send(ics);
    } catch (error) {
        logger.error(error, 'Failed to generate calendar invite');
        return res.status(500).json({ error: 'Could not generate calendar file' });
    }
});

// Remove a non-active scheduled/past/cancelled meeting from the database (cascades invitations, guest tokens & draft webinars).
app.delete('/api/meetings/:id', authMiddleware, removeHostedMeeting(pool, (err, msg) => logger.error(err, msg)));

// Update meeting status (start/end)
app.patch('/api/meetings/:id/status', authMiddleware, validateBody(updateMeetingStatusBody), async (req, res) => {
    try {
        const { status } = req.body;
        const user = (req as any).user as AuthPayload;
        const timestamp = status === 'active' ? ', actual_start = NOW()' : status === 'ended' ? ', actual_end = NOW()' : '';
        const result = await pool.query(
            `UPDATE meetings SET status = $1, updated_at = NOW()${timestamp}
             WHERE id = $2 AND tenant_id = $3 AND (host_id = $4 OR $5) AND status <> 'cancelled' RETURNING id`,
            // Platform admins can start or end any meeting in their tenant.
            [status, req.params.id, user.tenantId, user.sub, user.role === 'admin']
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Meeting not found or not owned by you' });

        res.json({ updated: true, status });
    } catch (err: any) {
        logger.error(err, 'Failed to update meeting status');
        res.status(500).json({ error: 'Failed to update meeting status' });
    }
});

// These legacy endpoints have no membership checks; keep them closed in the demo.
app.use('/api/meetings/:meetingId/participants', disableDemoPersistence);
app.use('/api/meetings/:meetingId/chat', disableDemoPersistence);

// Record participant join
app.post('/api/meetings/:meetingId/participants', validateBody(joinParticipantBody), async (req, res) => {
    try {
        const { userId, displayName, deviceType, ipAddress, userAgent } = req.body;
        const id = uuidv4();

        await pool.query(
            `INSERT INTO meeting_participants (id, meeting_id, user_id, display_name, device_type, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (meeting_id, user_id) DO UPDATE SET join_time = NOW(), leave_time = NULL`,
            [id, req.params.meetingId, userId || null, displayName, deviceType || 'desktop', ipAddress || null, userAgent || null]
        );

        res.status(201).json({ participantId: id });
    } catch (err: any) {
        logger.error(err, 'Failed to record participant');
        res.status(500).json({ error: 'Failed to record participant' });
    }
});

// Record participant leave
app.patch('/api/meetings/:meetingId/participants/:userId/leave', async (req, res) => {
    try {
        await pool.query(
            `UPDATE meeting_participants
       SET leave_time = NOW(), duration_sec = EXTRACT(EPOCH FROM (NOW() - join_time))::INT
       WHERE meeting_id = $1 AND user_id = $2 AND leave_time IS NULL`,
            [req.params.meetingId, req.params.userId]
        );

        res.json({ left: true });
    } catch (err: any) {
        logger.error(err, 'Failed to record participant leave');
        res.status(500).json({ error: 'Failed to record participant leave' });
    }
});

// Save chat message
app.post('/api/meetings/:meetingId/chat', validateBody(chatMessageBody), async (req, res) => {
    try {
        const { senderId, senderName, content, type, metadata } = req.body;
        const id = uuidv4();

        await pool.query(
            `INSERT INTO chat_messages (id, meeting_id, sender_id, sender_name, content, type, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [id, req.params.meetingId, senderId || null, senderName, content, type || 'text', metadata ? JSON.stringify(metadata) : null]
        );

        res.status(201).json({ messageId: id });
    } catch (err: any) {
        logger.error(err, 'Failed to save chat message');
        res.status(500).json({ error: 'Failed to save chat message' });
    }
});

// Get chat history
app.get('/api/meetings/:meetingId/chat', async (req, res) => {
    try {
        const { limit, before } = req.query;
        let query = `SELECT * FROM chat_messages WHERE meeting_id = $1`;
        const params: any[] = [req.params.meetingId];
        let idx = 2;

        if (before) { query += ` AND created_at < $${idx++}`; params.push(before); }
        query += ` ORDER BY created_at ASC LIMIT $${idx++}`;
        params.push(parseInt(limit as string) || 100);

        const result = await pool.query(query, params);

        res.json({
            messages: result.rows.map((m: any) => ({
                id: m.id,
                senderId: m.sender_id,
                senderName: m.sender_name,
                content: m.content,
                type: m.type,
                timestamp: m.created_at,
            })),
        });
    } catch (err: any) {
        logger.error(err, 'Failed to get chat history');
        res.status(500).json({ error: 'Failed to get chat history' });
    }
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// GLOBAL ERROR HANDLER
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

app.use((_req, res) => { res.status(404).json({ error: 'Route not found' }); });
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    logger.error(err, 'Unhandled error');
    res.status(500).json({ error: 'Internal server error' });
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// START
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const HOST = process.env.HOST || '0.0.0.0';
const server = http.createServer(app);

async function pruneExpiredTranscripts(): Promise<void> {
    try {
        const result = await rawPool.query('SELECT public.qsvc_prune_old_meeting_transcripts() AS removed');
        logger.info({ removed: result.rows[0]?.removed ?? 0 }, 'Pruned transcripts older than 90 days');
    } catch (error) {
        logger.warn({ error }, 'Transcript retention cleanup failed; verify migration 016 is applied');
    }
}
const transcriptRetentionTimer = setInterval(() => { void pruneExpiredTranscripts(); }, 24 * 60 * 60 * 1000);
transcriptRetentionTimer.unref();
void pruneExpiredTranscripts();

attachSignalingIfAvailable(server).then((attached) => {
    server.listen(PORT, HOST, () => {
        logger.info(`📋 QS-VC Meeting Service running on ${HOST}:${PORT}${attached ? ' (+ signaling /ws)' : ''}`);
    });
}).catch((err) => {
    logger.error(err, 'Failed to attach signaling WebSocket');
    process.exit(1);
});

process.on('SIGTERM', () => { clearInterval(transcriptRetentionTimer); rawPool.end(); process.exit(0); });
process.on('SIGINT', () => { clearInterval(transcriptRetentionTimer); rawPool.end(); process.exit(0); });
