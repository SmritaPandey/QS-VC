import { Router, type Request, type Response, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import type { Pool, PoolClient } from 'pg';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import type { AuthPayload } from './auth.js';
import {
    approvalExpirationDate,
    type CustomFieldDefinition,
    createWebinarRoomSchema,
    formatZodValidationError,
    idSchema,
    receiptSchema,
    registrationBody,
    validateWebinarAnswers,
    webinarBody,
} from './webinar-validation.js';
import { insertWithUniqueMeetingCodes } from './meeting-code.js';
import { normalizeMeetingSettings } from './meeting-settings.js';
import { DEFAULT_MEETING_PARTICIPANT_LIMIT, meetingParticipantLimit } from '../../../shared/meeting-capacity.cjs';
import { sendWebinarEmail } from '../../../shared/invitation-mail.cjs';

export { webinarBody };

const maxWebinarParticipants = meetingParticipantLimit(DEFAULT_MEETING_PARTICIPANT_LIMIT);
const createWebinarRoomBody = createWebinarRoomSchema(maxWebinarParticipants);

type Webinar = z.infer<typeof webinarBody>;
export function validWebinarAnswers(fields: Webinar['customFields'], answers: Record<string, string>) {
    return validateWebinarAnswers(fields as CustomFieldDefinition[], answers).ok;
}
async function transaction<T>(pool: Pool, tenantId: string, run: (client: PoolClient) => Promise<T>) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN'); await client.query("SELECT set_config('app.current_tenant', $1, true)", [tenantId]);
        const result = await run(client); await client.query('COMMIT'); return result;
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
}
const projection = `w.id, w.public_id AS "publicId", w.meeting_id AS "meetingId", w.title, w.description,
    w.registration_limit AS "registrationLimit", w.published, w.custom_fields AS "customFields", w.branding, w.speakers,
    m.meeting_code AS "meetingCode", m.title AS "meetingTitle", m.scheduled_start AS "scheduledStart", m.scheduled_end AS "scheduledEnd", m.status AS "meetingStatus"`;
async function owner(client: PoolClient, id: string, user: AuthPayload, lock = false) {
    return (await client.query(`SELECT ${projection} FROM public.webinars w
        JOIN public.meetings m ON m.id = w.meeting_id AND m.tenant_id = w.tenant_id
        WHERE w.id = $1 AND w.tenant_id = $2 AND w.owner_id = $3 AND m.host_id = $3 ${lock ? 'FOR UPDATE OF w' : ''}`,
        [id, user.tenantId, user.sub])).rows[0];
}
export function webinarsRouter(pool: Pool, auth: RequestHandler, feature: RequestHandler) {
    const router = Router();
    router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    const publicLimit = rateLimit({ windowMs: 60_000, limit: 15, standardHeaders: true, legacyHeaders: false });
    async function publicWebinar(publicId: unknown) {
        const parsed = idSchema.safeParse(publicId);
        if (!parsed.success) return { invalidId: true as const, ref: null };
        const ref = (await pool.query('SELECT * FROM public.qsvc_public_webinar($1)', [parsed.data])).rows[0] || null;
        return { invalidId: false as const, ref };
    }
    router.get('/public/:publicId', publicLimit, async (req, res) => {
        try {
            const lookup = await publicWebinar(req.params.publicId);
            if (lookup.invalidId) return res.status(400).json({ error: 'Invalid webinar registration link.' });
            if (!lookup.ref) return res.status(404).json({ error: 'This webinar registration page is not published or could not be found.' });
            const ref = lookup.ref;
            const data = await transaction(pool, ref.tenant_id, async client => {
                const row = (await client.query(`SELECT ${projection}
                    FROM public.webinars w JOIN public.meetings m ON m.id = w.meeting_id WHERE w.id = $1 AND w.published`, [ref.id])).rows[0];
                if (!row) return null;
                const registeredCount = (await client.query(
                    `SELECT COUNT(*)::int AS count FROM public.webinar_registrations WHERE webinar_id = $1 AND status <> 'rejected'`,
                    [ref.id],
                )).rows[0].count as number;
                return {
                    ...row,
                    registeredCount,
                    remainingSpots: Math.max(0, Number(row.registrationLimit || 0) - registeredCount),
                    registrationOpen: Number(row.registrationLimit || 0) > registeredCount && row.meetingStatus !== 'ended' && row.meetingStatus !== 'cancelled',
                };
            });
            if (!data) return res.status(404).json({ error: 'This webinar registration page is not published or could not be found.' });
            return res.json(data);
        } catch { return res.status(503).json({ error: 'Webinar details are temporarily unavailable.' }); }
    });
    router.post('/public/:publicId/registrations', publicLimit, async (req, res) => {
        const parsed = registrationBody.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json(formatZodValidationError(parsed.error, 'Check your registration name, email, and consent.'));
        }
        try {
            const lookup = await publicWebinar(req.params.publicId);
            if (lookup.invalidId) return res.status(400).json({ error: 'Invalid webinar registration link.' });
            if (!lookup.ref) return res.status(404).json({ error: 'This webinar registration page is not published or could not be found.' });
            const ref = lookup.ref;
            const receipt = randomBytes(32).toString('base64url'); const hash = createHash('sha256').update(receipt).digest('hex');
            const result = await transaction(pool, ref.tenant_id, async client => {
                const webinar = (await client.query(`SELECT custom_fields, registration_limit, title FROM public.webinars WHERE id = $1 AND published FOR UPDATE`, [ref.id])).rows[0];
                if (!webinar) return { status: 404 as const, error: 'Webinar registration is currently closed.' };
                const validatedAnswers = validateWebinarAnswers((webinar.custom_fields || []) as CustomFieldDefinition[], parsed.data.answers);
                if (!validatedAnswers.ok) return { status: 400 as const, error: validatedAnswers.error, fieldErrors: validatedAnswers.fieldErrors };
                const count = (await client.query(`SELECT COUNT(*)::int AS count FROM public.webinar_registrations WHERE webinar_id = $1 AND status <> 'rejected'`, [ref.id])).rows[0].count;
                if (count >= webinar.registration_limit) return { status: 409 as const, error: 'Registration is full.' };
                const id = randomUUID();
                await client.query(`INSERT INTO public.webinar_registrations(id, webinar_id, tenant_id, name, email, answers, access_key_hash)
                    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, ref.id, ref.tenant_id, parsed.data.name, parsed.data.email.toLowerCase(), JSON.stringify(validatedAnswers.answers), hash]);
                return { status: 201 as const, id, title: webinar.title };
            });
            if (result.status !== 201) {
                return res.status(result.status).json({ error: result.error, ...(result.fieldErrors ? { fieldErrors: result.fieldErrors } : {}) });
            }
            void sendWebinarEmail({
                to: parsed.data.email.toLowerCase(),
                type: 'registered',
                webinarTitle: result.title || 'QS-VC Webinar',
                name: parsed.data.name,
                statusPath: `/webinar/${encodeURIComponent(String(req.params.publicId))}`,
            }).catch(() => {});
            return res.status(201).json({ id: result.id, receipt, status: 'pending' });
        } catch (error) {
            const isDup = (error as { code?: string }).code === '23505';
            return res.status(isDup ? 409 : 503).json({
                error: isDup ? 'This email address is already registered for this webinar.' : 'Registration could not be saved. Try again shortly.',
            });
        }
    });
    router.post('/public/:publicId/status', publicLimit, async (req, res) => {
        const token = receiptSchema.safeParse(req.body?.receipt);
        if (!token.success) {
            return res.status(400).json({ error: 'Your saved registration receipt is invalid. Register again if needed.', invalidReceipt: true });
        }
        try {
            const lookup = await publicWebinar(req.params.publicId);
            if (lookup.invalidId) return res.status(400).json({ error: 'Invalid webinar registration link.' });
            if (!lookup.ref) return res.status(404).json({ error: 'This webinar registration page is not published or could not be found.' });
            const ref = lookup.ref;
            const result = await transaction(pool, ref.tenant_id, async client => (await client.query(`SELECT r.status, m.meeting_code AS "meetingCode"
                FROM public.webinar_registrations r JOIN public.webinars w ON w.id = r.webinar_id JOIN public.meetings m ON m.id = w.meeting_id
                WHERE r.webinar_id = $1 AND r.access_key_hash = $2 AND w.published`, [ref.id, createHash('sha256').update(token.data).digest('hex')])).rows[0]);
            if (!result) return res.status(404).json({ error: 'No registration matched that receipt.', invalidReceipt: true });
            return res.json({ status: result.status, ...(result.status === 'approved' ? { meetingCode: result.meetingCode } : {}) });
        } catch { return res.status(503).json({ error: 'Registration status is temporarily unavailable.' }); }
    });
    router.use(auth, feature);
    router.get('/owned-meetings', async (req, res) => {
        const user = (req as unknown as { user: AuthPayload }).user;
        try {
            return res.json({
                meetings: await transaction(pool, user.tenantId, async client => (await client.query(`SELECT id, title, meeting_code AS "meetingCode", scheduled_start AS "scheduledStart", scheduled_end AS "scheduledEnd", status
                    FROM public.meetings WHERE tenant_id = $1 AND host_id = $2 AND settings->>'meetingKind' = 'webinar' AND status IN ('waiting', 'active') ORDER BY COALESCE(scheduled_start, created_at) DESC LIMIT 100`, [user.tenantId, user.sub])).rows),
            });
        } catch { return res.status(503).json({ error: 'Could not load your webinar rooms.' }); }
    });
    router.post('/rooms', async (req, res) => {
        const parsed = createWebinarRoomBody.safeParse(req.body ?? {});
        if (!parsed.success) {
            return res.status(400).json(formatZodValidationError(parsed.error, 'Check the webinar room title, schedule, and capacity.'));
        }
        const user = (req as unknown as { user: AuthPayload }).user;
        const data = parsed.data;
        const startIso = data.scheduledStart ?? null;
        const endIso = startIso
            ? (data.scheduledEnd ?? new Date(Date.parse(startIso) + data.durationMinutes * 60_000).toISOString())
            : null;
        const type = startIso ? 'scheduled' : 'instant';
        const settings = normalizeMeetingSettings({
            meetingKind: 'webinar',
            webinar: true,
            maxParticipants: data.maxParticipants,
            e2eeRequired: data.e2eeRequired,
        });
        try {
            const created = await insertWithUniqueMeetingCodes(1, ([code]) => transaction(pool, user.tenantId, async client => {
                const roomId = randomUUID();
                const inserted = await client.query(
                    `INSERT INTO public.meetings (id, tenant_id, meeting_code, title, host_id, type, status, scheduled_start, scheduled_end, settings)
                     VALUES ($1, $2, $3, $4, $5, $6, 'waiting', $7, $8, $9)
                     RETURNING id, title, meeting_code AS "meetingCode", scheduled_start AS "scheduledStart", scheduled_end AS "scheduledEnd", status`,
                    [roomId, user.tenantId, code, data.title, user.sub, type, startIso, endIso, JSON.stringify(settings)],
                );
                return inserted.rows[0];
            }));
            return res.status(201).json({ meeting: created.result });
        } catch {
            return res.status(503).json({ error: 'Webinar room could not be created right now. Try again.' });
        }
    });
    router.get('/', async (req, res) => {
        const user = (req as unknown as { user: AuthPayload }).user;
        try {
            return res.json({
                webinars: await transaction(pool, user.tenantId, async client => (await client.query(`SELECT ${projection},
                    (SELECT COUNT(*)::int FROM public.webinar_registrations r WHERE r.webinar_id = w.id AND r.status = 'pending') AS "pendingCount",
                    (SELECT COUNT(*)::int FROM public.webinar_registrations r WHERE r.webinar_id = w.id AND r.status = 'approved') AS "approvedCount",
                    NOT w.published AND NOT EXISTS (SELECT 1 FROM public.webinar_registrations r WHERE r.webinar_id = w.id) AS "canRemove"
                    FROM public.webinars w
                    JOIN public.meetings m ON m.id = w.meeting_id AND m.tenant_id = w.tenant_id
                    WHERE w.tenant_id = $1 AND w.owner_id = $2 AND m.host_id = $2 ORDER BY w.created_at DESC LIMIT 100`, [user.tenantId, user.sub])).rows),
            });
        } catch { return res.status(503).json({ error: 'Could not load webinars.' }); }
    });
    async function save(req: Request, res: Response) {
        const parsed = webinarBody.safeParse(req.body); const id = req.params?.id ? idSchema.safeParse(req.params.id) : null;
        if (id && !id.success) return res.status(400).json({ error: 'Invalid webinar identifier.', fieldErrors: { id: 'Invalid webinar identifier.' } });
        if (!parsed.success) {
            return res.status(400).json(formatZodValidationError(parsed.error, 'Check the webinar settings, fields and HTTPS media URLs.'));
        }
        const user = (req as unknown as { user: AuthPayload }).user; const data = parsed.data;
        try {
            const result = await transaction(pool, user.tenantId, async client => {
                if (id?.success) {
                    const previous = await owner(client, id.data, user, true);
                    if (!previous) return null;
                    // Keep existing registrations attached to their original room.
                    if (previous.meetingId !== data.meetingId) throw new Error('MEETING_FIXED');
                    const registrations = (await client.query(`SELECT COUNT(*)::int AS count FROM public.webinar_registrations WHERE webinar_id = $1 AND status <> 'rejected'`, [id.data])).rows[0].count;
                    if (registrations > data.registrationLimit) throw new Error('CAPACITY');
                    await client.query(`UPDATE public.webinars SET title=$2, description=$3, registration_limit=$4, published=$5, custom_fields=$6, branding=$7, speakers=$8, updated_at=NOW() WHERE id=$1`,
                        [id.data, data.title, data.description, data.registrationLimit, data.published, JSON.stringify(data.customFields), JSON.stringify(data.branding), JSON.stringify(data.speakers)]);
                    return { id: id.data, publicId: previous.publicId };
                }
                // Registration must never change the live room's publishing policy.
                const meeting = (await client.query(`SELECT id FROM public.meetings
                    WHERE id = $1 AND tenant_id = $2 AND host_id = $3
                    AND settings->>'meetingKind' = 'webinar' AND status IN ('waiting', 'active') FOR UPDATE`,
                [data.meetingId, user.tenantId, user.sub])).rows[0];
                if (!meeting) return null;
                const webinarId = randomUUID(); const publicId = randomUUID();
                await client.query(`INSERT INTO public.webinars(id,public_id,tenant_id,meeting_id,owner_id,title,description,registration_limit,published,custom_fields,branding,speakers)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [webinarId,publicId,user.tenantId,data.meetingId,user.sub,data.title,data.description,data.registrationLimit,data.published,JSON.stringify(data.customFields),JSON.stringify(data.branding),JSON.stringify(data.speakers)]);
                return { id: webinarId, publicId };
            });
            if (!result) return res.sendStatus(404);
            return res.status(id ? 200 : 201).json(result);
        } catch (error) {
            const msg = (error as Error).message;
            if (msg === 'MEETING_FIXED') return res.status(409).json({ error: 'Keep the linked webinar room on an existing webinar, or create a new webinar for another room.' });
            if (msg === 'CAPACITY') return res.status(409).json({ error: 'Registration limit cannot be lower than the existing active/pending registrations.' });
            return res.status(503).json({ error: 'Webinar settings could not be saved right now. Try again.' });
        }
    }
    router.post('/', save); router.patch('/:id', save);
    router.delete('/:id', async (req, res) => {
        const id = idSchema.safeParse(req.params.id);
        if (!id.success) return res.status(400).json({ error: 'Invalid webinar identifier.' });
        const user = (req as unknown as { user: AuthPayload }).user;
        try {
            const status = await transaction(pool, user.tenantId, async client => {
                const webinar = await owner(client, id.data, user, true);
                if (!webinar) return 404;
                if (webinar.published) return 409;
                const deleted = await client.query(
                    `DELETE FROM public.webinars w WHERE w.id = $1 AND w.tenant_id = $2
                     AND NOT EXISTS (SELECT 1 FROM public.webinar_registrations r WHERE r.webinar_id = w.id)
                     RETURNING w.id`,
                    [id.data, user.tenantId],
                );
                return deleted.rows.length ? 204 : 409;
            });
            if (status === 404) return res.status(status).json({ error: 'Webinar not found.' });
            if (status === 409) return res.status(status).json({ error: 'Only unpublished webinars without registrations can be removed.' });
            return res.sendStatus(status);
        } catch { return res.status(503).json({ error: 'Could not remove this webinar.' }); }
    });
    router.get('/:id', async (req, res) => {
        const user = (req as unknown as { user: AuthPayload }).user;
        if (!idSchema.safeParse(req.params.id).success) return res.status(400).json({ error: 'Invalid webinar identifier.' });
        const limit = z.coerce.number().int().min(1).max(100).safeParse(req.query.limit ?? 100);
        const offset = z.coerce.number().int().min(0).max(100000).safeParse(req.query.offset ?? 0);
        if (!limit.success || !offset.success) return res.status(400).json({ error: 'Invalid registration page.' });
        try {
            const data = await transaction(pool, user.tenantId, async client => {
                const webinar = await owner(client, String(req.params.id), user); if (!webinar) return null;
                const registrations = (await client.query(`SELECT id,name,email,answers,status,created_at AS "createdAt" FROM public.webinar_registrations WHERE webinar_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [webinar.id, limit.data + 1, offset.data])).rows;
                return { ...webinar, registrations: registrations.slice(0, limit.data), registrationOffset: offset.data,
                    nextOffset: registrations.length > limit.data ? offset.data + limit.data : null };
            });
            return data ? res.json(data) : res.sendStatus(404);
        } catch { return res.status(503).json({ error: 'Could not load webinar details.' }); }
    });
    router.patch('/:id/registrations/:registrationId', async (req, res) => {
        const user = (req as unknown as { user: AuthPayload }).user; const decision = z.enum(['approved','rejected']).safeParse(req.body?.status);
        if (!decision.success || !idSchema.safeParse(req.params.id).success || !idSchema.safeParse(req.params.registrationId).success) {
            return res.status(400).json({ error: 'Invalid registration update request.' });
        }
        try {
            const result = await transaction(pool, user.tenantId, async client => {
                const webinar = await owner(client, String(req.params.id), user, true); if (!webinar) return false;
                const registration = (await client.query(`SELECT * FROM public.webinar_registrations WHERE id=$1 AND webinar_id=$2 FOR UPDATE`, [req.params.registrationId, webinar.id])).rows[0];
                if (!registration) return false;
                if (decision.data === 'approved') {
                    const count = (await client.query(`SELECT COUNT(*)::int AS count FROM public.webinar_registrations WHERE webinar_id=$1 AND status <> 'rejected' AND id<>$2`, [webinar.id,registration.id])).rows[0].count;
                    if (count >= webinar.registrationLimit) throw new Error('CAPACITY');
                    const expires = approvalExpirationDate(webinar.scheduledEnd, webinar.scheduledStart);
                    await client.query(`INSERT INTO public.guest_access_tokens(id,meeting_id,tenant_id,token_hash,created_by,expires_at,max_uses,webinar_registration_id)
                        VALUES ($1,$2,$3,$4,$5,$6,1000,$7) ON CONFLICT(token_hash) DO UPDATE SET revoked_at=NULL, expires_at=EXCLUDED.expires_at`,
                        [randomUUID(),webinar.meetingId,user.tenantId,registration.access_key_hash,user.sub,expires,registration.id]);
                } else await client.query(`UPDATE public.guest_access_tokens SET revoked_at=NOW() WHERE webinar_registration_id=$1 AND tenant_id=$2`, [registration.id,user.tenantId]);
                await client.query(`UPDATE public.webinar_registrations SET status=$2,reviewed_at=NOW() WHERE id=$1`, [registration.id,decision.data]);
                return { webinar, registration };
            });
            if (!result) return res.status(404).json({ error: 'Webinar registration was not found.' });
            if (result.registration?.email) {
                void sendWebinarEmail({
                    to: result.registration.email,
                    type: decision.data,
                    webinarTitle: result.webinar.title || result.webinar.meetingTitle || 'QS-VC Webinar',
                    meetingCode: result.webinar.meetingCode,
                    scheduledStart: result.webinar.scheduledStart,
                    name: result.registration.name,
                    statusPath: result.webinar.publicId ? `/webinar/${encodeURIComponent(result.webinar.publicId)}` : '/',
                }).catch(() => {});
            }
            return res.json({ status: decision.data });
        } catch (error) {
            if ((error as Error).message === 'CAPACITY') {
                return res.status(409).json({ error: 'Registration limit reached. Increase the registration limit before approving more attendees.' });
            }
            return res.status(503).json({ error: 'Registration could not be updated right now. Try again.' });
        }
    });
    router.delete('/:id/registrations/:registrationId', async (req, res) => {
        const user = (req as unknown as { user: AuthPayload }).user;
        if (!idSchema.safeParse(req.params.id).success || !idSchema.safeParse(req.params.registrationId).success) {
            return res.status(400).json({ error: 'Invalid registration identifier.' });
        }
        try {
            const removed = await transaction(pool, user.tenantId, async client => {
                const webinar = await owner(client, String(req.params.id), user, true);
                if (!webinar) return null;
                const deleted = await client.query(
                    `DELETE FROM public.webinar_registrations
                     WHERE id = $1 AND webinar_id = $2 AND tenant_id = $3
                     RETURNING id`,
                    [req.params.registrationId, webinar.id, user.tenantId],
                );
                return deleted.rows.length > 0;
            });
            return removed ? res.sendStatus(204) : res.status(404).json({ error: 'Webinar registration was not found.' });
        } catch {
            return res.status(503).json({ error: 'Registration could not be removed right now. Try again.' });
        }
    });
    return router;
}
