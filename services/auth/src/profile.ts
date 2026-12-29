import type { Request, Response } from 'express';
import type { JwtPayload } from 'jsonwebtoken';
import { sessionErrorStatus } from './sessions.js';
import { effectiveRole, isPlatformAdmin } from './platform-admins.js';

/** Strip all internal session/auth metadata keys before returning user preferences. */
export function sanitizePreferences(raw: unknown): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(
        Object.entries(raw as Record<string, unknown>).filter(([key]) => !key.startsWith('_auth')),
    );
}

export function profileHandler(verifyToken: (token: string) => Promise<JwtPayload>, pool: { query: (sql: string, values: unknown[]) => Promise<{ rows: any[] }> }) {
    return async (req: Request, res: Response) => {
        try {
            res.setHeader?.('Cache-Control', 'no-store');
            const authHeader = req.headers.authorization;
            if (!authHeader?.startsWith('Bearer ')) {
                return res.status(401).json({ code: 'AUTH_REQUIRED', error: 'Sign in to continue.' });
            }

            const payload = await verifyToken(authHeader.slice(7));
            const result = await pool.query(
                `SELECT id, tenant_id, email, display_name, phone_number, role, avatar_url, preferences, created_at, last_login_at
           FROM users WHERE id = $1 AND is_active = true`,
                [payload.sub]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({ code: 'ACCOUNT_NOT_FOUND', error: 'Account could not be found.' });
            }

            const user = result.rows[0];
            res.json({
                id: user.id,
                email: user.email,
                displayName: user.display_name,
                phoneNumber: user.phone_number,
                role: typeof user.email === 'string' ? effectiveRole(user.email, user.role) : user.role,
                isPlatformAdmin: typeof user.email === 'string' && isPlatformAdmin(user.email),
                avatarUrl: user.avatar_url,
                preferences: sanitizePreferences(user.preferences),
                tenantId: user.tenant_id,
                createdAt: user.created_at,
                lastLoginAt: user.last_login_at ?? null,
            });
        } catch (err) {
            const status = sessionErrorStatus(err);
            res.status(status).json({
                code: status === 401 ? 'SESSION_INVALID' : 'AUTH_UNAVAILABLE',
                error: status === 401 ? 'Your session has expired. Please sign in again.' : 'Account service is temporarily unavailable.',
            });
        }
    };
}
