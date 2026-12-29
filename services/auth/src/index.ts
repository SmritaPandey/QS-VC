import { signSession, verifySessionToken, prepareSessionSigning } from './session-token.js';
import { turnCredentials } from './turn.js';
import { serviceSecret } from '../../../shared/service-secrets.cjs';
import { profileHandler } from './profile.js';
import { phoneNumberSchema, registerBody } from './registration';
import { enterpriseRouter } from './enterprise-access.js';
import { enterpriseWorkspacesRouter } from './enterprise-workspaces.js';
import { businessWorkspacesRouter, businessAnalyticsRouter } from './business-workspaces.js';
import { platformAdminAnalyticsRouter } from './platform-admin-analytics.js';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { z } from 'zod';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';
import { databaseConfig } from '../../../shared/database.cjs';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import dotenv from 'dotenv';
import pino from 'pino';
import { planMeetingAdmins } from './plan-meeting-admins.js';
import { createSession, validateSession, requireEnterpriseTerm, endSession, endAllSessions, countActiveSessions, sessionErrorStatus, InvalidSessionError } from './sessions.js';
import { adminSsoRouter } from './admin-sso.js';
import { contactRouter, contactRequestError } from './contact.js';
import { downloadLeadRequestError } from './download-leads.js';
import { effectiveRole, isPlatformAdmin, assertPlatformAdminConfig } from './platform-admins.js';
import { enterpriseAnalytics } from './enterprise-analytics.js';
import { adminDeployment } from './admin-deployment.js';
import { FEATURE_MIN_PLAN, PLAN_LEVEL, getEntitlements, getPrivateConversationLimitMs } from '../../../shared/entitlements.cjs';
import { billingRouter, processMandateCancellations, processIntroTransitions, processExpiredPromotionalOffers } from './billing.js';
import {
    claimPendingBusinessInvitation,
    claimPendingEnterpriseInvitation,
    getPendingInvitesForEmail,
    getUserBusinessMembership,
    type BusinessMembershipRow,
} from './workspace-provisioning.js';
import { ssoRouter } from './sso.js';
import { inTenant, isProof, passwordBlocked, proofHash, type Account } from './sso-store.js';
import { personalSignInRouter } from './personal-sign-in.js';

dotenv.config({ path: '../../.env' });
assertPlatformAdminConfig();
if (process.env.NODE_ENV === 'production' && (!process.env.TURN_SECRET || process.env.TURN_SECRET === 'dev-turn-secret')) {
    throw new Error('Production TURN_SECRET must be set to a unique secret shared with the TURN server.');
}

const logger = pino({
    transport: process.env.NODE_ENV === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
    level: process.env.LOG_LEVEL || 'info',
    name: 'qsvc-auth',
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// VALIDATION SCHEMAS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━


const loginBody = z.object({
    email: z.string().trim().email('Invalid email').max(255),
    password: z.string().min(1, 'Password is required').max(128),
    tenantSlug: z.string().min(1).max(100).optional(),
    invitationToken: z.string().trim().min(16).max(200).optional(),
    invitationKind: z.enum(['business', 'enterprise']).optional(),
});

const updateProfileBody = z.object({
    displayName: z.string().min(1).max(100)
        .transform((s) => s.trim().replace(/<[^>]*>/g, '')).optional(),
    phoneNumber: phoneNumberSchema.optional(),
    avatarUrl: z.string().url('Invalid URL').max(2048).optional(),
    preferences: z.record(z.string(), z.any()).optional(),
}).refine((data) => Object.keys(data).some(k => (data as any)[k] !== undefined), {
    message: 'At least one field must be provided to update',
});

const DUMMY_PASSWORD_HASH = '$2a$12$C6UzMDM.H6dfI/f/IKcEeO9N2jN2M6M1i4yR3tS8xO5N8M2H7qG2W';

// Validate body middleware with clean user-facing error codes and no internals
function validateBody<T>(schema: z.ZodSchema<T>) {
    return (req: Request, res: Response, next: NextFunction) => {
        const result = schema.safeParse(req.body);
        if (!result.success) {
            return res.status(400).json({
                code: 'VALIDATION_ERROR',
                error: result.error.issues[0]?.message || 'Check your details and try again.',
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
app.disable('x-powered-by'); // Do not advertise the framework (OWASP A05).
// The AWS gateway connects over loopback and supplies the edge-verified client address.
app.set('trust proxy', 'loopback');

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
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    credentials: true,
}));
app.use(express.json({
    verify: (req, _res, buffer) => {
        if ((req.url || '').startsWith('/api/auth/billing/webhooks/')) {
            (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
        }
    },
}));

// Rate limiting
const generalLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests' } });
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many auth attempts, please try again later' } });
const billingOptionsLimiter = rateLimit({ windowMs: 60_000, max: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many payment options requests. Please try again shortly.' } });
// Signaling verifies each authenticated RPC, so do not apply the low browser API quota here.
app.use('/api/auth/verify', rateLimit({ windowMs: 15 * 60 * 1000, max: 3000, skip: req => { try { const value = jwt.verify(String(req.headers['x-qsvc-service-token'] || ''), serviceSecret('INTERNAL_AUTH_SECRET'), { algorithms: ['HS256'], audience: 'qsvc-auth-verify', issuer: 'qsvc-internal', maxAge: 30 }) as jwt.JwtPayload; return value.aud === 'qsvc-auth-verify' && value.iss === 'qsvc-internal'; } catch { return false; } }, keyGenerator: req => req.headers.authorization ? crypto.createHash('sha256').update(req.headers.authorization).digest('hex') : ipKeyGenerator(req.ip || 'unknown'), standardHeaders: true, legacyHeaders: false }));
app.use((req, res, next) => {
    // Public pricing is inexpensive and should not consume the account request budget.
    if (req.method === 'GET' && req.path === '/api/auth/billing/options') return billingOptionsLimiter(req, res, next);
    // Payment webhooks have their own higher, retry-friendly per-IP limit in billingRouter.
    if (req.path === '/api/auth/verify' || req.path.startsWith('/api/auth/billing/webhooks/')) return next();
    return generalLimiter(req, res, next);
});
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/login', authLimiter);
const inviteAcceptLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many invitation attempts. Please try again later.' },
});
const invitePreviewLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many invitation lookups. Please try again later.' },
});
app.use('/api/auth/workspace/enterprise/accept', inviteAcceptLimiter);
app.use('/api/auth/workspace/business/accept', inviteAcceptLimiter);
app.use('/api/auth/workspace/enterprise/invitation-preview', invitePreviewLimiter);
app.use('/api/auth/workspace/business/invitation-preview', invitePreviewLimiter);

const PORT = parseInt(process.env.PORT || process.env.AUTH_PORT || '4002', 10);

// Convert time string to seconds for JWT (avoids StringValue branded type issue)
function parseExpiry(val: string): number {
    const match = val.match(/^(\d+)\s*(s|m|h|d)$/i);
    if (!match) return 86400; // default 24h
    const n = parseInt(match[1], 10);
    const unit = match[2].toLowerCase();
    if (unit === 's') return n;
    if (unit === 'm') return n * 60;
    if (unit === 'h') return n * 3600;
    if (unit === 'd') return n * 86400;
    return 86400;
}
const JWT_EXPIRY = parseExpiry(process.env.JWT_EXPIRY || '24h');

const pool = new Pool(databaseConfig({ ...process.env, DATABASE_URL: process.env.AUTH_DATABASE_URL || process.env.DATABASE_URL }));
// Idle connections can fail during database restarts without a pending request.
pool.on('error', () => logger.warn('Database connection lost; the pool will reconnect on demand'));

app.use('/api/auth/contact', contactRouter(pool));

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// HELPERS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function generateToken(user: { id: string; email: string; tenantId: string; role: string; displayName: string }, sessionId: string) {
    return signSession({ sub: user.id, sessionId, email: user.email, tenantId: user.tenantId,
        role: user.role, displayName: user.displayName }, JWT_EXPIRY);
}

/**
 * The free tenant that public sign-ups join. Created on demand when a database was set up
 * without migration 004, which otherwise made every sign-up fail with "temporarily unavailable".
 */
async function personalTenantId(): Promise<string | null> {
    const find = () => pool.query(
        "SELECT id FROM tenants WHERE slug = 'personal-free' AND plan = 'free' AND is_active = true"
    );
    let result = await find();
    if (result.rows.length === 1) return result.rows[0].id;
    try {
        await pool.query(
            `INSERT INTO tenants (name, slug, plan, max_participants, max_duration_min, storage_quota_gb)
             VALUES ('Personal accounts', 'personal-free', 'free', 100, 60, 0)
             ON CONFLICT (slug) DO NOTHING`
        );
        result = await find();
        if (result.rows.length === 1) {
            logger.warn('Created the missing personal-free tenant; run db/migrate.js on this database');
            return result.rows[0].id;
        }
        logger.error("A tenant with slug 'personal-free' exists but is inactive or not on the free plan");
    } catch (err) {
        logger.error(err, "The personal-free tenant is missing and could not be created; run db/migrate.js (migration 005 grants this)");
    }
    return null;
}

async function verifyToken(token: string): Promise<jwt.JwtPayload> {
    const payload = await verifySessionToken(token);
    if (typeof payload === 'string') throw new Error('Invalid token');
    await validateSession(pool, payload);
    const result = await pool.query(
        `SELECT email, role FROM users WHERE id = $1 AND tenant_id = $2 AND is_active = true`,
        [payload.sub, payload.tenantId],
    );
    if (result.rows.length !== 1) throw new InvalidSessionError('Account is no longer active');
    const user = result.rows[0];
    const role = effectiveRole(user.email, user.role);
    // Existing allow-listed admin sessions take effect immediately, without requiring a new login.
    if (role !== user.role) {
        await pool.query('UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2 AND role <> $1', [role, payload.sub]);
    }
    return { ...payload, email: user.email, role } as jwt.JwtPayload;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ROUTES
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function issueSessionTokenByUserId(userId: string): Promise<string | null> {
    const account = await pool.query<{ id: string; tenant_id: string; email: string; display_name: string; role: string }>(
        `SELECT u.id, u.tenant_id, u.email, u.display_name, u.role
         FROM users u
         JOIN tenants t ON t.id = u.tenant_id
         WHERE u.id = $1 AND u.is_active AND t.is_active
         LIMIT 1`,
        [userId],
    );
    const row = account.rows[0];
    if (!row) return null;
    const sessionId = await createSession(pool, row.id);
    return generateToken({
        id: row.id,
        tenantId: row.tenant_id,
        email: row.email,
        role: effectiveRole(row.email, row.role),
        displayName: row.display_name,
    }, sessionId);
}

function applyBusinessMembershipToEntitlementRow<T extends Record<string, any>>(
    row: T,
    membership: BusinessMembershipRow | null,
    now: Date,
): T {
    if (!membership || !membership.is_active || membership.status !== 'active') return row;
    if (membership.plan_expires_at && new Date(membership.plan_expires_at).getTime() <= now.getTime()) return row;
    const current = getEntitlements({ ...row }, now);
    if (current.status === 'enterprise_approved' || current.plan === 'enterprise') return row;
    const currentLevel = PLAN_LEVEL[current.plan as keyof typeof PLAN_LEVEL] ?? 0;
    const teamPlan = membership.plan === 'business_plus' ? 'business' : membership.plan;
    const teamLevel = PLAN_LEVEL[teamPlan as keyof typeof PLAN_LEVEL] ?? 0;
    if (currentLevel >= teamLevel && (current.status === 'paid_active' || current.status === 'trial_active')) return row;
    return {
        ...row,
        subscription_plan: teamPlan,
        trial_started_at: membership.plan === 'business_trial' ? (row.trial_started_at ?? now.toISOString()) : row.trial_started_at,
        trial_ends_at: membership.plan === 'business_trial' ? (membership.plan_expires_at ?? new Date(now.getTime() + 14 * 86400_000).toISOString()) : row.trial_ends_at,
        subscription_expires_at: membership.plan === 'business_trial' ? row.subscription_expires_at : (membership.plan_expires_at ?? row.subscription_expires_at),
    };
}

app.use('/api/auth/workspace/enterprise-analytics', enterpriseAnalytics(verifyToken, pool));
app.use('/api/auth/workspace/business-analytics', businessAnalyticsRouter(pool, verifyToken, logger));
app.use('/api/auth/meeting-admins', planMeetingAdmins(pool, verifyToken));
app.use('/api/auth/enterprise', enterpriseRouter(verifyToken, pool));
app.use('/api/auth/workspace/enterprise', enterpriseWorkspacesRouter(pool, verifyToken, logger, { issueSession: issueSessionTokenByUserId }));
app.use('/api/auth/workspace/business', businessWorkspacesRouter(pool, verifyToken, logger, { issueSession: issueSessionTokenByUserId }));
app.use('/api/auth/admin/sso', adminSsoRouter(pool, verifyToken, action => logger.warn({ action }, 'Admin SSO action failed')));
app.use('/api/auth/admin', platformAdminAnalyticsRouter(verifyToken, pool));
app.use('/api/auth/billing', billingRouter(pool, verifyToken, logger));
async function issueSsoSession(account: Account) {
    await requireEnterpriseTerm(pool, account.id);
    const sessionId = await createSession(pool, account.id);
    const user = { id: account.id, tenantId: account.tenant_id, email: account.email,
        displayName: account.display_name, role: account.role, avatarUrl: account.avatar_url };
    return { token: await generateToken(user, sessionId), user };
}
app.use('/api/auth/sso/personal', personalSignInRouter(pool, verifyToken, issueSsoSession, personalTenantId));
app.use('/api/auth/sso', ssoRouter(pool, verifyToken, issueSsoSession, action => logger.warn({ action }, 'Organisation SSO request failed')));

// Health check
app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'qsvc-auth' });
});

app.get('/ready', async (_req, res) => {
    try {
        await pool.query('SELECT 1 FROM enterprise_access_terms LIMIT 0');
        await pool.query('SELECT trial_days, billing_period, replaces_subscription_id FROM payment_subscriptions LIMIT 0');
        await pool.query('SELECT 1 FROM payment_mandate_cancellations LIMIT 0');
        await pool.query('SELECT needs_review, review_reason FROM payment_captures LIMIT 0');
        await pool.query('SELECT phone_number FROM users LIMIT 0');
        await pool.query('SELECT 1 FROM sso_connections LIMIT 0');
        res.json({ status: 'ready' });
    } catch {
        res.status(503).json({ status: 'unavailable', dependency: 'database' });
    }
});

type ClaimedWorkspaceSummary = {
    kind: 'business' | 'enterprise';
    workspaceName: string;
    plan: string;
    role: string;
    tenantId: string;
};

async function tryClaimInvitationForUser(
    userId: string,
    email: string,
    invitationToken?: string,
    invitationKind?: 'business' | 'enterprise',
): Promise<ClaimedWorkspaceSummary | null> {
    if (!invitationToken || !isProof(invitationToken)) return null;
    const tokenHash = proofHash(invitationToken);
    const order: Array<'business' | 'enterprise'> = invitationKind
        ? [invitationKind]
        : ['enterprise', 'business'];
    for (const kind of order) {
        try {
            if (kind === 'enterprise') {
                const c = await claimPendingEnterpriseInvitation(pool, { userId, email, tokenHash });
                if (c.tenant_id) {
                    return {
                        kind: 'enterprise',
                        workspaceName: c.workspace_name || 'Enterprise Workspace',
                        plan: 'enterprise',
                        role: c.role || 'member',
                        tenantId: c.tenant_id,
                    };
                }
            } else {
                const c = await claimPendingBusinessInvitation(pool, { userId, email, tokenHash });
                if (c.workspace_id && c.tenant_id) {
                    return {
                        kind: 'business',
                        workspaceName: c.workspace_name || 'Business Workspace',
                        plan: c.plan || 'business',
                        role: c.role || 'member',
                        tenantId: c.tenant_id,
                    };
                }
            }
        } catch {
            // Leave detailed error reporting to the explicit /accept or /claim step if mismatch occurs.
        }
    }
    return null;
}

// Register
app.post('/api/auth/register', validateBody(registerBody), async (req, res) => {
    if (process.env.QSVC_ENTERPRISE_TERMS_REQUIRED === 'yes') {
        return res.status(403).json({ code: 'SIGNUP_DISABLED', error: 'Your organisation provisions accounts for this workspace.' });
    }
    try {
        const { password, displayName, phoneNumber, tenantSlug, invitationToken, invitationKind } = req.body;
        const email = String(req.body.email).trim().toLowerCase();

        if (await passwordBlocked(pool, email)) {
            return res.status(403).json({ code: 'SSO_REQUIRED', error: 'Use your organisation sign-in for this email address.' });
        }
        // Public signup cannot enrol users into an organisation or a paid tenant.
        if (tenantSlug) {
            return res.status(403).json({ code: 'SSO_REQUIRED', error: 'Enterprise access requires organisation SSO / SAML.' });
        }
        const tenantId = await personalTenantId();
        if (!tenantId) {
            return res.status(503).json({ code: 'SERVICE_UNAVAILABLE', error: 'Account creation is temporarily unavailable. Please try again later.' });
        }
        // Platform-admin addresses cannot be claimed through public sign-up (there is no email
        // verification yet). Operators open this briefly with QSVC_ADMIN_SIGNUP_OPEN=yes.
        if (isPlatformAdmin(email) && process.env.QSVC_ADMIN_SIGNUP_OPEN !== 'yes') {
            return res.status(409).json({ code: 'EMAIL_EXISTS', error: 'This email already has an account. Sign in to continue.' });
        }
        const role = effectiveRole(email, 'member');

        // An address that already belongs to any organisation must not get a second account:
        // the duplicate would make the original user's sign-in ambiguous and lock them out.
        const existing = await pool.query(
            'SELECT 1 FROM users WHERE lower(email) = $1 LIMIT 1',
            [email]
        );
        if (existing.rows.length > 0) {
            return res.status(409).json({ code: 'EMAIL_EXISTS', error: 'This email already has an account. Sign in to continue.' });
        }

        // Hash password and create user
        const passwordHash = await bcrypt.hash(password, 12);
        const userId = uuidv4();

        await pool.query(
            `INSERT INTO users (id, tenant_id, email, display_name, phone_number, password_hash, role,
                subscription_plan, trial_started_at, trial_ends_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, NULL)`,
            [userId, tenantId, email, displayName, phoneNumber, passwordHash, role]
        );

        const claimedWorkspace = await tryClaimInvitationForUser(userId, email, invitationToken, invitationKind);
        const activeTenantId = claimedWorkspace?.tenantId || tenantId;

        const sessionId = await createSession(pool, userId);
        const token = await generateToken({ id: userId, email, tenantId: activeTenantId, role, displayName }, sessionId);

        logger.info({ userId, tenantId: activeTenantId }, 'User registered');
        res.set('Cache-Control', 'no-store').status(201).json({
            token,
            user: { id: userId, email, displayName, role, tenantId: activeTenantId },
            ...(claimedWorkspace ? { claimedWorkspace } : {}),
        });
    } catch (err: any) {
        if (err?.code === '23505') {
            return res.status(409).json({ code: 'EMAIL_EXISTS', error: 'This email already has an account. Sign in to continue.' });
        }
        logger.error({ code: err?.code }, 'Registration failed');
        res.status(500).json({ code: 'SERVICE_UNAVAILABLE', error: 'Account creation is temporarily unavailable. Please try again.' });
    }
});

// Login
app.post('/api/auth/login', validateBody(loginBody), async (req, res) => {
    try {
        const { email, password, tenantSlug, invitationToken, invitationKind } = req.body;
        if (await passwordBlocked(pool, email)) {
            return res.status(403).json({ code: 'SSO_REQUIRED', error: 'Use your organisation sign-in for this email address.' });
        }

        const result = await pool.query(
            `SELECT id, tenant_id, email, display_name, password_hash, role, avatar_url
       FROM users WHERE lower(email) = lower($1) AND is_active = true
       AND tenant_id IN (SELECT id FROM tenants WHERE is_active = true AND ($2::text IS NULL OR slug = $2))`,
            [email, tenantSlug || null]
        );

        if (result.rows.length !== 1) {
            await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => false);
            return res.status(401).json({ code: 'INVALID_CREDENTIALS', error: 'Invalid email or password.' });
        }

        const user = result.rows[0];
        const validPassword = user.password_hash
            ? await bcrypt.compare(password, user.password_hash)
            : (await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => false), false);

        if (!validPassword) {
            return res.status(401).json({ code: 'INVALID_CREDENTIALS', error: 'Invalid email or password.' });
        }

        if (!isPlatformAdmin(user.email)) {
            try {
                await requireEnterpriseTerm(pool, user.id);
            } catch (error) {
                if (sessionErrorStatus(error) === 401) {
                    return res.status(403).json({ code: 'ENTERPRISE_TERM_EXPIRED', error: 'Your workspace access term has expired. Contact your administrator.' });
                }
                throw error;
            }
        }

        // Listed platform admins are promoted on sign-in, so existing accounts get full access too.
        const role = effectiveRole(user.email, user.role);
        if (role !== user.role) {
            await pool.query('UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2', [role, user.id]);
            user.role = role;
            logger.info({ userId: user.id }, 'Platform admin role applied');
        }

        const claimedWorkspace = await tryClaimInvitationForUser(user.id, user.email, invitationToken, invitationKind);
        const activeTenantId = claimedWorkspace?.tenantId || user.tenant_id;

        const sessionId = await createSession(pool, user.id);

        const token = await generateToken({
            id: user.id,
            email: user.email,
            tenantId: activeTenantId,
            role: user.role,
            displayName: user.display_name,
        }, sessionId);

        logger.info({ userId: user.id, tenantId: activeTenantId }, 'User logged in');
        res.set('Cache-Control', 'no-store').json({
            token,
            user: {
                id: user.id,
                email: user.email,
                displayName: user.display_name,
                role: user.role,
                avatarUrl: user.avatar_url,
                tenantId: activeTenantId,
            },
            ...(claimedWorkspace ? { claimedWorkspace } : {}),
        });
    } catch (err: any) {
        logger.error({ code: err?.code }, 'Login failed');
        res.status(500).json({ code: 'SERVICE_UNAVAILABLE', error: 'Sign-in is temporarily unavailable. Please try again.' });
    }
});

// Verify token
app.get('/api/auth/verify', async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader?.startsWith('Bearer ')) {
            return res.status(401).json({ error: 'No token provided' });
        }

        const token = authHeader.slice(7);
        const payload = await verifyToken(token);
        const result = await pool.query(
            `SELECT u.email, u.role, u.subscription_plan, u.trial_started_at, u.trial_ends_at, u.subscription_expires_at, u.enterprise_status, t.plan AS tenant_plan,
                    access.expires_at AS enterprise_access_expires_at
             FROM users u JOIN tenants t ON t.id = u.tenant_id
             LEFT JOIN public.enterprise_access_terms access ON access.user_id = u.id
             WHERE u.id = $1 AND u.tenant_id = $2 AND u.is_active AND t.is_active`,
            [payload.sub, payload.tenantId],
        );
        if (!result.rows.length) return res.status(401).json({ valid: false, error: 'Invalid token' });
        const now = new Date();
        if (process.env.NODE_ENV === 'development' && process.env.QSVC_TRIAL_NOW) {
            const fakeNow = new Date(process.env.QSVC_TRIAL_NOW);
            if (!Number.isNaN(fakeNow.getTime())) now.setTime(fakeNow.getTime());
        }
        const role = effectiveRole(result.rows[0].email, result.rows[0].role);
        const businessMembership = await getUserBusinessMembership(pool, payload.sub);
        const effectiveRow = applyBusinessMembershipToEntitlementRow(result.rows[0], businessMembership, now);
        const entitlements = getEntitlements({ ...effectiveRow, role, isPlatformAdmin: isPlatformAdmin(result.rows[0].email) }, now);
        const managed = await pool.query(
            "SELECT owner_id FROM public.active_plan_meeting_admins WHERE tenant_id = $1 AND delegate_id = $2 AND role = 'admin'",
            [payload.tenantId, payload.sub],
        );
        res.set('Cache-Control', 'no-store');
        res.json({ valid: true, payload: {
            ...payload,
            role,
            isPlatformAdmin: isPlatformAdmin(result.rows[0].email),
            plan: entitlements.plan,
            status: entitlements.status,
            managedMeetingOwnerIds: managed.rows.map(row => row.owner_id),
            privateConversationLimitMs: getPrivateConversationLimitMs({ sub: payload.sub, isPlatformAdmin: isPlatformAdmin(result.rows[0].email), ...entitlements }),
        } });
    } catch (err) {
        const status = sessionErrorStatus(err);
        res.status(status).json({ valid: false, error: status === 401 ? 'Invalid token' : 'Authentication temporarily unavailable' });
    }
});

// Invalidate this account session on the server, not just in browser storage.
app.post('/api/auth/logout', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const header = req.headers.authorization;
        if (!header?.startsWith('Bearer ')) return res.status(401).json({ code: 'AUTH_REQUIRED', error: 'No active session found.' });
        const payload = await verifyToken(header.slice(7));
        await endSession(pool, payload);
        res.json({ loggedOut: true });
    } catch (error) {
        const status = sessionErrorStatus(error);
        res.status(status).json({
            code: status === 401 ? 'SESSION_INVALID' : 'LOGOUT_UNAVAILABLE',
            error: status === 401 ? 'Your session has already ended.' : 'Sign out could not finish. Please retry.',
        });
    }
});

// Revoke every active device/browser session for the signed-in user.
app.post('/api/auth/logout-all', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const header = req.headers.authorization;
        if (!header?.startsWith('Bearer ')) return res.status(401).json({ code: 'AUTH_REQUIRED', error: 'Sign in required.' });
        const payload = await verifyToken(header.slice(7));
        if (typeof payload.sub !== 'string' || typeof payload.tenantId !== 'string') {
            return res.status(401).json({ code: 'SESSION_INVALID', error: 'Invalid session.' });
        }
        await endAllSessions(pool, payload.sub, payload.tenantId);
        res.json({ loggedOutAll: true });
    } catch (error) {
        const status = sessionErrorStatus(error);
        res.status(status).json({
            code: status === 401 ? 'SESSION_INVALID' : 'LOGOUT_UNAVAILABLE',
            error: status === 401 ? 'Your session has already ended.' : 'Could not sign out all devices. Please retry.',
        });
    }
});

// Safe summary of active sessions (count only — never exposes session identifiers).
app.get('/api/auth/sessions', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const header = req.headers.authorization;
        if (!header?.startsWith('Bearer ')) return res.status(401).json({ code: 'AUTH_REQUIRED', error: 'Sign in required.' });
        const payload = await verifyToken(header.slice(7));
        if (typeof payload.sub !== 'string' || typeof payload.tenantId !== 'string') {
            return res.status(401).json({ code: 'SESSION_INVALID', error: 'Invalid session.' });
        }
        const activeCount = await countActiveSessions(pool, payload.sub, payload.tenantId);
        res.json({ activeCount });
    } catch (error) {
        const status = sessionErrorStatus(error);
        res.status(status).json({
            code: status === 401 ? 'SESSION_INVALID' : 'SERVICE_UNAVAILABLE',
            error: status === 401 ? 'Invalid session.' : 'Session information is temporarily unavailable.',
        });
    }
});

// Get current user profile
app.get('/api/auth/me', profileHandler(verifyToken, pool));

// Search registered users within the caller's tenant (for meeting invitations)
app.get('/api/users/search', async (req, res) => {
    try {
        const header = req.headers.authorization;
        if (!header?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token provided' });
        const user = await verifyToken(header.slice(7));
        const q = String(req.query.q || '').trim();
        if (!q || q.length < 1) return res.json({ users: [] });

        const searchPattern = `%${q.toLowerCase()}%`;
        const result = await pool.query(
            `SELECT id, email, display_name AS "displayName", avatar_url AS "avatarUrl", role
             FROM users
             WHERE tenant_id = $1 AND is_active = true
               AND (lower(display_name) LIKE $2 OR lower(email) LIKE $2)
             ORDER BY display_name ASC
             LIMIT 20`,
            [user.tenantId, searchPattern]
        );
        res.json({ users: result.rows });
    } catch (err) {
        const status = sessionErrorStatus(err);
        res.status(status).json({ error: status === 401 ? 'Invalid session' : 'Failed to search users' });
    }
});

app.get('/api/auth/me/entitlements', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const authorization = req.get('authorization');
    if (!authorization?.startsWith('Bearer ')) {
        return res.json({ plan: 'guest', status: 'paid_active', trialEndsAt: null, trialUsed: false, features: [], featureMinimumPlans: FEATURE_MIN_PLAN, privateConversationLimitSeconds: 0 });
    }
    try {
        const user = await verifyToken(authorization.slice(7));
        const result = await pool.query(
            `SELECT u.email, u.role, u.subscription_plan, u.trial_started_at, u.trial_ends_at, u.subscription_expires_at, u.enterprise_status, u.enterprise_workspace_role, t.plan AS tenant_plan,
                    access.expires_at AS enterprise_access_expires_at,
                    EXISTS (SELECT 1 FROM public.meeting_plan_owners o WHERE o.id = u.id AND o.tenant_id = u.tenant_id) AS meeting_delegation
             FROM users u JOIN tenants t ON t.id = u.tenant_id
             LEFT JOIN public.enterprise_access_terms access ON access.user_id = u.id
             WHERE u.id = $1 AND u.tenant_id = $2 AND u.is_active AND t.is_active`,
            [user.sub, user.tenantId],
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Account not found' });
        const row = result.rows[0];
        let now = new Date();
        if (process.env.NODE_ENV === 'development' && process.env.QSVC_TRIAL_NOW) {
            const fakeNow = new Date(process.env.QSVC_TRIAL_NOW);
            if (!Number.isNaN(fakeNow.getTime())) now = fakeNow;
        }
        const role = effectiveRole(row.email, row.role);
        const businessMembership = await getUserBusinessMembership(pool, user.sub);
        const effectiveRow = applyBusinessMembershipToEntitlementRow(row, businessMembership, now);
        const entitlements = getEntitlements({ ...effectiveRow, role, isPlatformAdmin: isPlatformAdmin(row.email) }, now);
        const privateConversationLimitMs = getPrivateConversationLimitMs({ sub: user.sub, isPlatformAdmin: isPlatformAdmin(row.email), ...entitlements });
        const pendingWorkspaceInvitations = await getPendingInvitesForEmail(pool, row.email);
        const workspaceMeta = await inTenant(pool, user.tenantId, async db => {
            const ew = row.enterprise_workspace_role != null
                ? await db.query('SELECT deployment_mode, seat_limit FROM public.enterprise_workspaces WHERE tenant_id = $1', [user.tenantId])
                : { rows: [] as Array<{ deployment_mode: string; seat_limit: number }> };
            const bw = businessMembership && businessMembership.is_active && businessMembership.status === 'active'
                ? {
                    rows: [{
                        workspace_id: businessMembership.workspace_id,
                        role: businessMembership.role,
                        plan: businessMembership.plan,
                        seat_limit: businessMembership.seat_limit,
                        workspace_name: businessMembership.workspace_name,
                        billing_source: businessMembership.billing_source,
                    }],
                }
                : await db.query<{ workspace_id: string; role: string; plan: string; seat_limit: number; workspace_name?: string; billing_source?: string }>(
                    `SELECT bm.workspace_id, bm.role, bw.plan, bw.seat_limit, bw.name AS workspace_name, bw.billing_source
                     FROM public.business_workspace_members bm
                     JOIN public.business_workspaces bw ON bw.id = bm.workspace_id
                     WHERE bm.user_id = $1 AND bm.tenant_id = $2 AND bm.status = 'active' AND bw.is_active = true
                     LIMIT 1`,
                    [user.sub, user.tenantId],
                ).catch(() => ({ rows: [] as Array<{ workspace_id: string; role: string; plan: string; seat_limit: number; workspace_name?: string; billing_source?: string }> }));
            const bwOwner = bw.rows.length
                ? bw
                : await db.query<{ workspace_id: string; role: string; plan: string; seat_limit: number; workspace_name?: string; billing_source?: string }>(
                    `SELECT id AS workspace_id, 'owner'::text AS role, plan, seat_limit, name AS workspace_name, billing_source
                     FROM public.business_workspaces
                     WHERE owner_user_id = $1 AND tenant_id = $2 AND is_active = true
                     LIMIT 1`,
                    [user.sub, user.tenantId],
                ).catch(() => ({ rows: [] as Array<{ workspace_id: string; role: string; plan: string; seat_limit: number; workspace_name?: string; billing_source?: string }> }));
            return {
                enterpriseWorkspace: ew.rows.length === 1,
                deploymentMode: ew.rows[0]?.deployment_mode ?? null,
                enterpriseSeatLimit: ew.rows[0]?.seat_limit ?? null,
                businessWorkspace: bwOwner.rows.length === 1 || entitlements.plan === 'business' || entitlements.plan === 'business_trial',
                businessWorkspaceRole: bwOwner.rows[0]?.role ?? null,
                businessWorkspaceName: bwOwner.rows[0]?.workspace_name ?? null,
                businessSeatLimit: bwOwner.rows[0]?.seat_limit ?? null,
                businessBillingSource: bwOwner.rows[0]?.billing_source ?? null,
            };
        });
        res.json({
            ...entitlements,
            environment: adminDeployment().mode,
            isPlatformAdmin: isPlatformAdmin(row.email),
            enterpriseWorkspace: workspaceMeta.enterpriseWorkspace,
            enterpriseWorkspaceRole: row.enterprise_workspace_role ?? null,
            deploymentMode: workspaceMeta.deploymentMode,
            enterpriseSeatLimit: workspaceMeta.enterpriseSeatLimit,
            businessWorkspace: workspaceMeta.businessWorkspace,
            businessWorkspaceRole: workspaceMeta.businessWorkspaceRole,
            businessWorkspaceName: workspaceMeta.businessWorkspaceName,
            businessSeatLimit: workspaceMeta.businessSeatLimit,
            businessBillingSource: workspaceMeta.businessBillingSource,
            pendingWorkspaceInvitations,
            meetingDelegation: row.meeting_delegation === true,
            privateConversationLimitSeconds: privateConversationLimitMs === null ? null : Math.floor(privateConversationLimitMs / 1000),
        });
    } catch (error) {
        const status = sessionErrorStatus(error);
        res.status(status).json({ error: status === 401 ? 'Invalid session' : 'Entitlements unavailable' });
    }
});

app.get('/api/auth/admin/ai-usage', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (process.env.QSVC_DEPLOYMENT !== 'onprem' || process.env.QSVC_AI_GATEWAY_ENABLED !== 'true') return res.sendStatus(404);
    const authorization = req.get('authorization');
    if (!authorization?.startsWith('Bearer ')) return res.sendStatus(401);
    try {
        const user = await verifyToken(authorization.slice(7));
        if (user.role !== 'admin' || !isPlatformAdmin(user.email)) return res.sendStatus(403);
    } catch (error) {
        return res.sendStatus(sessionErrorStatus(error));
    }
    try {
        const response = await fetch('http://ai-gateway:4011/usage', {
            headers: { Authorization: 'Bearer ' + process.env.QSVC_AI_GATEWAY_TOKEN },
            redirect: 'error',
            signal: AbortSignal.timeout(2500),
        });
        if (response.ok) return res.json(await response.json());
    } catch { /* AI availability is independent of the admin dashboard. */ }
    return res.status(503).json({ error: 'AI temporarily unavailable' });
});

// Administrative plan information is scoped to the verified caller's tenant.
app.get('/api/auth/admin/plan', async (req, res) => {
    const authorization = req.get('authorization');
    if (!authorization?.startsWith('Bearer ')) return res.status(401).json({ error: 'Sign in required' });
    try {
        const user = await verifyToken(authorization.slice(7));
        if (user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required' });
        const result = await pool.query(
            `SELECT name, plan, max_participants AS "maxParticipants",
                    max_duration_min AS "maxDurationMinutes", storage_quota_gb AS "storageQuotaGb"
             FROM tenants WHERE id = $1 AND is_active`,
            [user.tenantId],
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Organisation not found' });
        res.set('Cache-Control', 'no-store').json(result.rows[0]);
    } catch (error) {
        const status = sessionErrorStatus(error);
        res.status(status).json({ error: status === 401 ? 'Invalid session' : 'Plan information unavailable' });
    }
});

// Update profile
app.patch('/api/auth/me', validateBody(updateProfileBody), async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader?.startsWith('Bearer ')) {
            return res.status(401).json({ error: 'No token provided' });
        }

        const payload = await verifyToken(authHeader.slice(7));
        const { displayName, phoneNumber, avatarUrl, preferences } = req.body;

        const fields: string[] = [];
        const values: any[] = [];
        let idx = 1;

        if (displayName) { fields.push(`display_name = $${idx++}`); values.push(displayName); }
        if (phoneNumber !== undefined) { fields.push(`phone_number = $${idx++}`); values.push(phoneNumber); }
        if (avatarUrl !== undefined) { fields.push(`avatar_url = $${idx++}`); values.push(avatarUrl); }
        if (preferences) {
            const safePreferences = Object.fromEntries(
                Object.entries(preferences).filter(([key]) => !key.startsWith('_auth')),
            );
            // Preserve both _authSessionId and _authSessionIds from the stored row so user profile updates can never corrupt or revoke sessions.
            fields.push(`preferences = (COALESCE(preferences, '{}'::jsonb) - '_authSessionId' - '_authSessionIds') || $${idx++}::jsonb || jsonb_strip_nulls(jsonb_build_object('_authSessionId', preferences->'_authSessionId', '_authSessionIds', preferences->'_authSessionIds'))`);
            values.push(JSON.stringify(safePreferences));
        }

        if (fields.length === 0) {
            return res.status(400).json({ error: 'No fields to update' });
        }

        fields.push(`updated_at = NOW()`);
        values.push(payload.sub);

        await pool.query(
            `UPDATE users SET ${fields.join(', ')} WHERE id = $${idx}`,
            values
        );

        res.json({ updated: true });
    } catch (err: any) {
        logger.error(err, 'Profile update failed');
        res.status(500).json({ error: 'Update failed' });
    }
});

// Generate TURN credentials (time-limited)
app.get('/api/auth/turn-credentials', turnCredentials(verifyToken));

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// GLOBAL ERROR HANDLER
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

app.use((_req, res) => { res.status(404).json({ error: 'Route not found' }); });
app.use(contactRequestError);
app.use(downloadLeadRequestError);
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    logger.error(err, 'Unhandled error');
    res.status(500).json({ error: 'Internal server error' });
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// START
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

void prepareSessionSigning().then(() => {
    serviceSecret('INTERNAL_AUTH_SECRET');
    serviceSecret('TURN_ACCESS_SECRET');
    app.listen(PORT, process.env.HOST || '0.0.0.0', () => logger.info({ port: PORT }, 'Auth service listening'));
    let processingCancellations = false;
    const cancelMandates = async () => {
        if (processingCancellations) return;
        processingCancellations = true;
        try { await processMandateCancellations(pool, logger); await processIntroTransitions(pool, logger); await processExpiredPromotionalOffers(pool, logger); }
        catch { logger.error('Payment maintenance queues are unavailable. Check database migrations.'); }
        finally { processingCancellations = false; }
    };
    void cancelMandates();
    setInterval(() => { void cancelMandates(); }, 30_000).unref();
}).catch(() => { logger.fatal('Auth signing keys are missing or invalid. Check the secret configuration.'); process.exitCode = 1; });

process.on('SIGTERM', () => { pool.end(); process.exit(0); });
process.on('SIGINT', () => { pool.end(); process.exit(0); });
