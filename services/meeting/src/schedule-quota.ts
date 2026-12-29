export const WEEKLY_SCHEDULE_LIMIT = 7;
export const WEEKLY_SCHEDULE_WINDOW_HOURS = 168;

export interface ScheduleQuotaStatus {
    limit: number;
    used: number;
    remaining: number;
    windowHours: number;
    nextSlotAt: string | null;
}

export async function getScheduleQuota(
    pool: { query(sql: string, values: unknown[]): Promise<{ rows: Array<{ used?: string | number; oldest?: string | Date | null }> }> },
    user: { sub: string; tenantId: string },
): Promise<ScheduleQuotaStatus> {
    const result = await pool.query(
        `SELECT count(*)::int AS used, min(stamp) AS oldest
         FROM public.meeting_schedule_quota, unnest(issued_at) AS stamp
         WHERE user_id = $1 AND tenant_id = $2
           AND stamp > statement_timestamp() - INTERVAL '168 hours'`,
        [user.sub, user.tenantId],
    );
    const row = result.rows[0];
    const used = Math.min(WEEKLY_SCHEDULE_LIMIT, Math.max(0, Number(row?.used ?? 0) || 0));
    const remaining = Math.max(0, WEEKLY_SCHEDULE_LIMIT - used);
    const oldestMs = row?.oldest ? new Date(row.oldest).getTime() : NaN;
    const nextSlotAt = remaining === 0 && Number.isFinite(oldestMs)
        ? new Date(oldestMs + WEEKLY_SCHEDULE_WINDOW_HOURS * 3_600_000).toISOString()
        : null;
    return {
        limit: WEEKLY_SCHEDULE_LIMIT,
        used,
        remaining,
        windowHours: WEEKLY_SCHEDULE_WINDOW_HOURS,
        nextSlotAt,
    };
}

export async function reserveScheduleQuota(
    pool: { query(sql: string, values: unknown[]): Promise<{ rows: unknown[] }> },
    user: { sub: string; tenantId: string },
    count: number,
): Promise<boolean> {
    if (!Number.isInteger(count) || count < 1 || count > WEEKLY_SCHEDULE_LIMIT) return false;
    // The upsert locks the user's row, so simultaneous requests on different devices share a limit.
    const result = await pool.query(
        `INSERT INTO public.meeting_schedule_quota (user_id, tenant_id, issued_at)
         VALUES ($1, $2, array_fill(statement_timestamp(), ARRAY[$3::integer]))
         ON CONFLICT (user_id) DO UPDATE SET issued_at =
             ARRAY(SELECT stamp FROM unnest(meeting_schedule_quota.issued_at) AS stamp
                   WHERE stamp > statement_timestamp() - INTERVAL '168 hours') || EXCLUDED.issued_at
         WHERE (SELECT count(*) FROM unnest(meeting_schedule_quota.issued_at) AS stamp
                WHERE stamp > statement_timestamp() - INTERVAL '168 hours') + $3::integer <= $4::integer
         RETURNING user_id`,
        [user.sub, user.tenantId, count, WEEKLY_SCHEDULE_LIMIT],
    );
    return result.rows.length > 0;
}
