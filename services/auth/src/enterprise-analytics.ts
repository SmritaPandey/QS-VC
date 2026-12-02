import { Router } from 'express';
import type { JwtPayload } from 'jsonwebtoken';
import type { Pool } from 'pg';
import { z } from 'zod';
import { sessionErrorStatus } from './sessions.js';
import { inTenant } from './sso-store.js';

export function enterpriseAnalytics(verify: (token: string) => Promise<JwtPayload>, pool: Pool) {
    const router = Router();
    router.get('/', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const authorization = req.get('authorization');
        if (!authorization?.startsWith('Bearer ')) return res.sendStatus(401);
        const days = z.enum(['7', '30', '90']).safeParse(req.query.days ?? '30');
        if (!days.success) return res.status(400).json({ error: 'Choose 7, 30, or 90 days.' });
        try {
            const user = await verify(authorization.slice(7));
            const rows = await inTenant(pool, user.tenantId, async db => {
                const access = await db.query(
                    `SELECT 1 FROM public.enterprise_workspaces w
                     JOIN public.users u ON u.tenant_id = w.tenant_id
                     WHERE w.tenant_id = $1 AND u.id = $2 AND u.is_active AND u.enterprise_workspace_role = 'owner'`,
                    [user.tenantId, user.sub],
                );
                if (access.rows.length !== 1) return null;
                const result = await db.query(
                    `WITH occurrences AS (
                        SELECT session_id, min(started_at) AS started_at, count(*) AS attendance,
                               count(*) FILTER (WHERE incomplete) AS incomplete,
                               sum((participant->>'durationMs')::numeric) AS attendance_ms
                        FROM public.vc_session_reports
                        WHERE tenant_id = $1 AND started_at >=
                            (date_trunc('day', now() AT TIME ZONE 'UTC') - ($2::int - 1) * interval '1 day') AT TIME ZONE 'UTC'
                        GROUP BY session_id
                    )
                    SELECT to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                           count(*)::int AS meetings, sum(attendance)::int AS attendance,
                           count(*) FILTER (WHERE incomplete > 0)::int AS "incompleteMeetings",
                           round(sum(attendance_ms) / 60000)::float8 AS "participantMinutes"
                    FROM occurrences GROUP BY 1 ORDER BY 1 DESC`,
                    [user.tenantId, Number(days.data)],
                );
                return result.rows;
            });
            if (!rows) return res.sendStatus(403);
            return res.json({ rows });
        } catch (error) {
            return res.sendStatus(sessionErrorStatus(error));
        }
    });
    return router;
}
