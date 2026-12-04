import express from 'express';
import type { JwtPayload } from 'jsonwebtoken';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { isPlatformAdmin } from './platform-admins.js';
import { sessionErrorStatus } from './sessions.js';
import { bearerToken } from './workspace-governance-helpers.js';

function dailyOccurrencesSql(direction: 'ASC' | 'DESC') {
    return `WITH occurrences AS (
        SELECT session_id,
            to_char(MIN(started_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
            COUNT(DISTINCT peer_id)::integer AS attendance,
            BOOL_OR(incomplete) AS incomplete,
            COALESCE(SUM(COALESCE((participant->>'activeMinutes')::integer, 0)), 0)::integer AS participant_minutes
        FROM public.vc_session_reports
        WHERE tenant_id = $1 AND started_at >= NOW() - ($2::integer * INTERVAL '1 day')
        GROUP BY session_id
    )
    SELECT day, COUNT(*)::integer AS meetings, COALESCE(SUM(attendance), 0)::integer AS attendance,
        COUNT(*) FILTER (WHERE incomplete)::integer AS "incompleteMeetings",
        COALESCE(SUM(participant_minutes), 0)::integer AS "participantMinutes"
    FROM occurrences GROUP BY 1 ORDER BY 1 ${direction}`;
}

async function resolveTargetTenant(db: PoolClient, user: JwtPayload, slugParam: unknown): Promise<{ tenantId: string; ok: boolean }> {
    const slug = typeof slugParam === 'string' && slugParam.trim() ? slugParam.trim().toLowerCase() : null;
    if (slug && user.email && isPlatformAdmin(user.email)) {
        const tenantRes = await db.query<{ id: string }>('SELECT id FROM public.tenants WHERE slug = $1', [slug]);
        return tenantRes.rows.length ? { tenantId: tenantRes.rows[0].id, ok: true } : { tenantId: String(user.tenantId), ok: false };
    }
    return { tenantId: String(user.tenantId), ok: true };
}

async function verifyEnterpriseAnalyticsRole(db: PoolClient, tenantId: string, userId: string): Promise<boolean> {
    const access = await db.query(
        `SELECT 1 FROM public.users u
         JOIN public.enterprise_workspaces w ON w.tenant_id = u.tenant_id
         WHERE w.tenant_id = $1 AND u.id = $2 AND u.is_active AND u.enterprise_workspace_role IN ('owner', 'admin', 'manager')`,
        [tenantId, userId],
    );
    return access.rows.length > 0;
}

export function enterpriseAnalytics(verify: (token: string) => Promise<JwtPayload>, pool: Pool) {
    const router = express.Router();

    // Preserved contract for enterprise-analytics.test.ts (`{ rows }`)
    router.get('/', async (req, res) => {
        const token = bearerToken(req);
        if (!token) return res.status(401).json({ error: 'Authentication required.' });
        const days = z.enum(['7', '30', '90']).safeParse(req.query.days ?? '30');
        if (!days.success) return res.status(400).json({ error: 'Choose 7, 30, or 90 days.' });
        let db: PoolClient | undefined;
        try {
            const user = await verify(token);
            db = await pool.connect();
            await db.query('BEGIN');
            await db.query("SELECT set_config('app.current_tenant', $1, true)", [user.tenantId]);
            if (!await verifyEnterpriseAnalyticsRole(db, String(user.tenantId), String(user.sub))) {
                await db.query('ROLLBACK');
                return res.status(403).json({ error: 'Enterprise analytics require workspace owner, admin, or manager access.' });
            }
            const { rows } = await db.query(dailyOccurrencesSql('DESC'), [user.tenantId, Number(days.data)]);
            await db.query('COMMIT');
            return res.json({ rows });
        } catch (error) {
            await db?.query('ROLLBACK').catch(() => undefined);
            const status = error instanceof Error ? sessionErrorStatus(error) : 500;
            return res.status(status).json({ error: status === 401 ? 'Authentication required.' : 'Enterprise analytics could not be loaded.' });
        } finally {
            db?.release();
        }
    });

    router.get('/summary', async (req, res) => {
        const token = bearerToken(req);
        if (!token) return res.status(401).json({ error: 'Authentication required.' });
        const days = z.enum(['7', '30', '90']).safeParse(req.query.days ?? '30');
        if (!days.success) return res.status(400).json({ error: 'Choose 7, 30, or 90 days.' });
        const numDays = Number(days.data);
        let db: PoolClient | undefined;
        try {
            const user = await verify(token);
            db = await pool.connect();
            await db.query('BEGIN');
            const target = await resolveTargetTenant(db, user, req.query.slug);
            if (!target.ok) {
                await db.query('ROLLBACK');
                return res.status(404).json({ error: 'Enterprise tenant not found.' });
            }
            const tenantId = target.tenantId;
            await db.query("SELECT set_config('app.current_tenant', $1, true)", [tenantId]);

            const isPlatform = Boolean(user.email && isPlatformAdmin(user.email));
            if (!isPlatform && !await verifyEnterpriseAnalyticsRole(db, tenantId, String(user.sub))) {
                await db.query('ROLLBACK');
                return res.status(403).json({ error: 'Enterprise analytics require workspace owner, admin, or manager access.' });
            }

            const dailyRes = await db.query<{ day: string; meetings: number; attendance: number; incompleteMeetings: number; participantMinutes: number }>(
                dailyOccurrencesSql('ASC'),
                [tenantId, numDays],
            );
            const peakRes = await db.query<{ hour: number; meetings: number }>(
                `SELECT EXTRACT(HOUR FROM started_at AT TIME ZONE 'UTC')::integer AS hour, COUNT(DISTINCT session_id)::integer AS meetings
                 FROM public.vc_session_reports WHERE tenant_id = $1 AND started_at >= NOW() - ($2::integer * INTERVAL '1 day')
                 GROUP BY 1 ORDER BY 1 ASC`,
                [tenantId, numDays],
            );
            const deptRes = await db.query<{ department: string; members: number; active_members: number; hosted_meetings: number; total_minutes: number }>(
                'SELECT department, members, active_members, hosted_meetings, total_minutes FROM public.qsvc_enterprise_department_activity($1, $2)',
                [tenantId, numDays],
            );
            const qualityRes = await db.query<{ avg_latency_ms: string | null; avg_packet_loss_pct: string | null; sample_count: string }>(
                `SELECT ROUND(AVG(NULLIF(participant->>'rttMs', '')::numeric), 1)::text AS avg_latency_ms,
                        ROUND(AVG(NULLIF(participant->>'packetLossPct', '')::numeric), 2)::text AS avg_packet_loss_pct,
                        COUNT(*) FILTER (WHERE (participant ? 'rttMs') OR (participant ? 'packetLossPct'))::text AS sample_count
                 FROM public.vc_session_reports WHERE tenant_id = $1 AND started_at >= NOW() - ($2::integer * INTERVAL '1 day')`,
                [tenantId, numDays],
            );
            await db.query('COMMIT');

            const daily = dailyRes.rows;
            const totalMeetings = daily.reduce((sum, d) => sum + d.meetings, 0);
            const totalAttendance = daily.reduce((sum, d) => sum + d.attendance, 0);
            const totalMinutes = daily.reduce((sum, d) => sum + d.participantMinutes, 0);
            const peakByHour = Array.from({ length: 24 }, (_, hour) => ({ hour, meetings: peakRes.rows.find(r => r.hour === hour)?.meetings ?? 0 }));
            const peakBucket = peakByHour.reduce((best, cur) => (cur.meetings > best.meetings ? cur : best), peakByHour[0]);
            const qRow = qualityRes.rows[0];

            return res.json({
                days: numDays,
                daily,
                totals: {
                    meetings: totalMeetings,
                    attendance: totalAttendance,
                    participantMinutes: totalMinutes,
                    totalHours: Math.round((totalMinutes / 60) * 10) / 10,
                    avgAttendance: totalMeetings > 0 ? Math.round((totalAttendance / totalMeetings) * 10) / 10 : 0,
                    avgDurationMin: totalMeetings > 0 ? Math.round(totalMinutes / totalMeetings) : 0,
                    activeUsers: deptRes.rows.reduce((sum, d) => sum + d.active_members, 0),
                    totalUsers: deptRes.rows.reduce((sum, d) => sum + d.members, 0),
                    peakHourUtc: peakBucket && peakBucket.meetings > 0 ? peakBucket.hour : null,
                },
                peakHours: peakByHour,
                byDepartment: deptRes.rows.map(r => ({ department: r.department, members: r.members, activeMembers: r.active_members, hostedMeetings: r.hosted_meetings, totalMinutes: r.total_minutes })),
                quality: {
                    sampleCount: Number(qRow?.sample_count ?? 0),
                    avgLatencyMs: qRow?.avg_latency_ms != null ? Number(qRow.avg_latency_ms) : null,
                    avgPacketLossPct: qRow?.avg_packet_loss_pct != null ? Number(qRow.avg_packet_loss_pct) : null,
                },
            });
        } catch (error) {
            await db?.query('ROLLBACK').catch(() => undefined);
            const status = error instanceof Error ? sessionErrorStatus(error) : 500;
            return res.status(status).json({ error: status === 401 ? 'Authentication required.' : 'Enterprise analytics could not be loaded.' });
        } finally {
            db?.release();
        }
    });

    return router;
}
