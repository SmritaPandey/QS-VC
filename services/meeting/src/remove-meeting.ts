import type { Request, Response } from 'express';
import { z } from 'zod';
import { delegatedMeetingAccess } from './meeting-visibility.js';

interface QueryPool {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}

/**
 * Deletes a non-active scheduled/past/cancelled meeting owned by the caller (or delegated control admin)
 * once no published webinar has active registrations referencing it.
 */
export function removeHostedMeeting(pool: QueryPool, logError: (err: unknown, msg: string) => void) {
    return async (req: Request, res: Response) => {
        const id = z.string().uuid().safeParse(req.params.id);
        if (!id.success) return res.status(400).json({ error: 'Invalid meeting ID' });
        const user = (req as any).user as { sub: string; tenantId: string; role: string };
        const isPlatformAdmin = user.role === 'admin';
        try {
            const lookup = await pool.query(
                `SELECT meetings.id, meetings.status,
                    EXISTS (
                        SELECT 1 FROM public.webinars w
                        JOIN public.webinar_registrations r ON r.webinar_id = w.id
                        WHERE w.meeting_id = meetings.id AND w.published
                    ) AS "hasActiveWebinar"
                 FROM public.meetings
                 WHERE meetings.id = $1 AND meetings.tenant_id = $2
                     AND (meetings.host_id = $3 OR $4 OR ${delegatedMeetingAccess('$3', true)})`,
                [id.data, user.tenantId, user.sub, isPlatformAdmin],
            );
            if (!lookup.rows.length) return res.status(404).json({ error: 'Meeting not found or not owned by you' });
            if (lookup.rows[0].status === 'active') {
                return res.status(409).json({ error: 'End the active meeting before removing it.' });
            }
            if (lookup.rows[0].hasActiveWebinar) {
                return res.status(409).json({ error: 'Unpublish or clear registrations on the linked webinar before removing this meeting.' });
            }
            const deleted = await pool.query(
                `DELETE FROM public.meetings
                 WHERE meetings.id = $1 AND meetings.tenant_id = $2
                     AND (meetings.host_id = $3 OR $4 OR ${delegatedMeetingAccess('$3', true)})
                     AND meetings.status <> 'active'
                 RETURNING meetings.id`,
                [id.data, user.tenantId, user.sub, isPlatformAdmin],
            );
            if (!deleted.rows.length) return res.status(404).json({ error: 'Meeting not found' });
            return res.sendStatus(204);
        } catch (error) {
            logError(error, 'Failed to remove meeting');
            return res.status(503).json({ error: 'Could not remove this meeting right now. Try again.' });
        }
    };
}
