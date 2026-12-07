import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { AuthPayload } from './auth.js';

const idSchema = z.string().uuid();
const codeSchema = z.string().trim().toUpperCase().regex(/^[0-9A-F]{10}$/);
const nameSchema = z.string().trim().min(1).max(80);
const tokenPattern = /^Bearer ([A-Za-z0-9_-]{43})$/;
const date = z.string().datetime({ offset: true })
    .refine(value => Number.isFinite(Date.parse(value)), 'Invalid date.')
    .transform(value => new Date(value).toISOString());
const item = z.object({
    id: z.string().min(1).max(100),
    type: z.enum(['text', 'image', 'video']),
    content: z.string().trim().min(1).max(2048),
    seconds: z.number().int().min(3).max(120),
    startsAt: date.optional(),
    endsAt: date.optional(),
}).superRefine((value, ctx) => {
    if (value.startsAt && value.endsAt && value.startsAt >= value.endsAt) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endsAt'], message: 'End time must be after start time.' });
    }
    if (value.type === 'text') return;
    try {
        const url = new URL(value.content);
        if (url.protocol === 'https:' && !url.username && !url.password) return;
    } catch { /* Invalid URL. */ }
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['content'], message: 'Media requires an HTTPS URL without credentials.' });
});
const update = z.object({
    name: nameSchema.optional(),
    mode: z.enum(['signage', 'presentation']).optional(),
    items: z.array(item).max(30).refine(items => new Set(items.map(value => value.id)).size === items.length, 'Item IDs must be unique.').optional(),
}).refine(value => Object.keys(value).length > 0, 'Send at least one field to update.');
const sdp = z.string().min(1).max(48_000).startsWith('v=0');
const offerSchema = z.object({ type: z.literal('offer'), sdp });
const answerSchema = z.object({ type: z.literal('answer'), sdp });
const iceUrl = z.string().max(300).regex(/^(?:stun|stuns|turn|turns):[A-Za-z0-9.\[\]:-]+(?:\?transport=(?:udp|tcp))?$/i);
const iceSchema = z.array(z.object({
    urls: z.union([iceUrl, z.array(iceUrl).min(1).max(8)]),
    username: z.string().max(256).optional(),
    credential: z.string().max(256).optional(),
})).max(8).refine(servers => servers.reduce((count, server) => count + (Array.isArray(server.urls) ? server.urls.length : 1), 0) <= 8);
const cast = z.object({ offer: offerSchema });
const answerBody = z.object({ id: idSchema, answer: answerSchema });
const pairBody = z.object({ code: codeSchema, name: nameSchema });
const displayFields = `id, name, mode, items, last_seen_at > now() - interval '30 seconds' AS online,
    COALESCE(session_expires_at > now(), false) AS presenting,
    CASE WHEN session_expires_at > now() THEN CASE WHEN answer IS NULL THEN 'connecting' ELSE 'presenting' END
        ELSE 'idle' END AS "presentationState"`;
const clearSession = 'session_id = NULL, offer = NULL, answer = NULL, ice_servers = NULL, session_expires_at = NULL';
const ownerMatch = 'tenant_id = $1 AND owner_id = $2';
const sessionFields = `session_id AS "sessionId", offer, answer, ice_servers AS "iceServers",
    session_expires_at > now() AS "sessionActive"`;

type Context = { actor?: AuthPayload; deviceHash?: string; code?: string; cleanup?: boolean };
type DisplaySessionRow = {
    sessionId: string | null;
    offer: z.infer<typeof offerSchema> | null;
    answer: z.infer<typeof answerSchema> | null;
    iceServers: z.infer<typeof iceSchema> | null;
    sessionActive: boolean | null;
};
type PlayerRow = DisplaySessionRow & {
    name: string | null;
    mode: 'signage' | 'presentation';
    items: z.infer<typeof item>[];
    code: string | null;
    expiresAt: Date | null;
    expired: boolean | null;
};
type Logger = { error(error: unknown, message: string): void };

function deviceHash(req: Request) {
    const token = tokenPattern.exec(req.get('authorization') || '')?.[1];
    return token ? createHash('sha256').update(token).digest('hex') : undefined;
}

function session(row: DisplaySessionRow, player: boolean) {
    if (!row.sessionActive || !row.sessionId || !row.offer) return null;
    return player
        ? { id: row.sessionId, offer: row.offer, iceServers: row.iceServers ?? [] }
        : { id: row.sessionId, offer: row.offer, ...(row.answer && { answer: row.answer }) };
}

function invalid(res: Response, result: z.ZodError) {
    res.status(400).json({ error: result.issues[0]?.message || 'Invalid request.' });
}

async function withDisplay<T>(pool: Pool, context: Context, run: (client: PoolClient) => Promise<T>) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_tenant', $1, true),
            set_config('app.display_actor', $2, true), set_config('app.display_device', $3, true),
            set_config('app.display_code', $4, true), set_config('app.display_cleanup', $5, true)`,
        [context.actor?.tenantId ?? '', context.actor?.sub ?? '', context.deviceHash ?? '', context.code ?? '', context.cleanup ? 'on' : 'off']);
        const value = await run(client);
        await client.query('COMMIT');
        return value;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

async function relayServers(authUrl: string, authorization?: string) {
    if (!authorization) return [];
    try {
        const response = await fetch(`${authUrl.replace(/\/$/, '')}/api/auth/turn-credentials`, {
            headers: { Authorization: authorization }, redirect: 'error', signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) return [];
        const payload = z.object({ iceServers: iceSchema }).safeParse(await response.json());
        return payload.success ? payload.data.iceServers : [];
    } catch {
        // Local display casting can connect directly when TURN is unavailable.
        return [];
    }
}

export function displaysRouter(pool: Pool, auth: RequestHandler, logger: Logger, authUrl = '') {
    const router = Router();
    const limit = (max: number) => rateLimit({
        windowMs: 60_000, limit: max, standardHeaders: true, legacyHeaders: false,
        message: { error: 'Too many display requests. Try again shortly.' },
    });
    const playerLimit = rateLimit({
        windowMs: 60_000, limit: 75, standardHeaders: true, legacyHeaders: false,
        keyGenerator: req => deviceHash(req) ?? 'invalid-display-token',
        message: { error: 'Too many requests for this display. Try again shortly.' },
    });
    router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    const route = (name: string, handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
        async (req, res) => {
            try { await handler(req, res); }
            catch (error) {
                // SQL errors may contain values such as pairing codes or ICE data.
                logger.error({ code: (error as { code?: string })?.code }, name);
                res.status(503).json({ error: 'Display service is unavailable. Try again shortly.' });
            }
        };
    const contextFor = (req: Request) => ({ actor: (req as Request & { user: AuthPayload }).user });
    const ownerFor = (req: Request) => {
        const { actor } = contextFor(req);
        return [actor.tenantId, actor.sub];
    };

    router.post('/enroll', limit(12), route('enroll display', async (_req, res) => {
        const deviceToken = randomBytes(32).toString('base64url');
        const hash = createHash('sha256').update(deviceToken).digest('hex');
        const enrollment = await withDisplay(pool, { deviceHash: hash, cleanup: true }, async db => {
            // Bound cleanup work per enrollment so it stays cheap under bursts.
            await db.query(`DELETE FROM public.paired_displays WHERE id IN (
                SELECT id FROM public.paired_displays WHERE pairing_expires_at <= now()
                ORDER BY pairing_expires_at, id LIMIT 32
            )`);
            for (let attempt = 0; attempt < 3; attempt++) {
                const code = randomBytes(5).toString('hex').toUpperCase();
                const inserted = await db.query<{ expiresAt: Date }>(`
                    INSERT INTO public.paired_displays (device_hash, pairing_code, pairing_expires_at)
                    VALUES ($1, $2, now() + interval '10 minutes')
                    ON CONFLICT (pairing_code) DO NOTHING RETURNING pairing_expires_at AS "expiresAt"`, [hash, code]);
                if (inserted.rows[0]) return { code, ...inserted.rows[0] };
            }
            throw new Error('Pairing code collision');
        });
        return res.status(201).json({ deviceToken, ...enrollment });
    }));

    router.get('/player', limit(2400), playerLimit, route('sync display player', async (req, res) => {
        const hash = deviceHash(req);
        if (!hash) return res.status(401).json({ error: 'Display enrollment is required.' });
        const fields = `name, mode, items, pairing_code AS code, pairing_expires_at AS "expiresAt",
            pairing_expires_at <= now() AS expired, ${sessionFields}`;
        const row = await withDisplay(pool, { deviceHash: hash }, async db => {
            const fetched = await db.query<PlayerRow>(`
                WITH heartbeat AS (
                    UPDATE public.paired_displays SET last_seen_at = now()
                    WHERE device_hash = $1 AND last_seen_at <= now() - interval '10 seconds'
                      AND (pairing_expires_at IS NULL OR pairing_expires_at > now())
                    RETURNING ${fields}
                )
                SELECT * FROM heartbeat
                UNION ALL SELECT ${fields} FROM public.paired_displays
                WHERE device_hash = $1 AND NOT EXISTS (SELECT 1 FROM heartbeat)`, [hash]);
            const player = fetched.rows[0];
            if (player?.sessionId && !player.sessionActive) await db.query(`
                UPDATE public.paired_displays SET ${clearSession}
                WHERE device_hash = $1 AND session_id = $2 AND session_expires_at <= now()`, [hash, player.sessionId]);
            return player;
        });
        if (!row) return res.status(401).json({ error: 'Display enrollment was removed. Pair the display again.' });
        if (row.expired) return res.status(410).json({ error: 'Pairing code expired. Generate a new code.' });
        const activeSession = session(row, true);
        return res.json({
            name: row.name, paired: row.name !== null, items: row.items,
            mode: row.mode,
            code: row.code, expiresAt: row.expiresAt, session: activeSession,
        });
    }));

    router.post('/player/answer', limit(1200), playerLimit, route('answer presentation', async (req, res) => {
        const hash = deviceHash(req);
        if (!hash) return res.status(401).json({ error: 'Display enrollment is required.' });
        const body = answerBody.safeParse(req.body);
        if (!body.success) return invalid(res, body.error);
        const updated = await withDisplay(pool, { deviceHash: hash }, db => db.query(`
            UPDATE public.paired_displays SET answer = $3, last_seen_at = now()
            WHERE device_hash = $1 AND session_id = $2 AND session_expires_at > now()
              AND (answer IS NULL OR answer = $3)
            RETURNING id`, [hash, body.data.id, JSON.stringify(body.data.answer)]));
        if (!updated.rows.length) return res.status(404).json({ error: 'This presentation is no longer accepting answers.' });
        return res.sendStatus(204);
    }));

    router.get('/', limit(1200), auth, route('list displays', async (req, res) => {
        const result = await withDisplay(pool, contextFor(req), db => db.query(`
            SELECT ${displayFields} FROM public.paired_displays WHERE ${ownerMatch} ORDER BY lower(name), id`, ownerFor(req)));
        return res.json({ displays: result.rows });
    }));

    router.post('/pair', limit(20), auth, route('pair display', async (req, res) => {
        const body = pairBody.safeParse(req.body);
        if (!body.success) return invalid(res, body.error);
        const [tenant, owner] = ownerFor(req);
        const paired = await withDisplay(pool, { ...contextFor(req), code: body.data.code }, async db => {
            await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`qsvc-displays:${tenant}:${owner}`]);
            const count = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM public.paired_displays WHERE ${ownerMatch}`, [tenant, owner]);
            if (count.rows[0].count >= 50) return { full: true as const };
            const result = await db.query(`
                UPDATE public.paired_displays SET tenant_id = $1, owner_id = $2, name = $4, pairing_code = NULL, pairing_expires_at = NULL
                WHERE pairing_code = $3 AND tenant_id IS NULL AND pairing_expires_at > now()
                RETURNING ${displayFields}`, [tenant, owner, body.data.code, body.data.name]);
            return { full: false as const, display: result.rows[0] };
        });
        if (paired.full) return res.status(409).json({ error: 'You have reached the limit of 50 paired displays.' });
        if (!paired.display) return res.status(404).json({ error: 'This pairing code is invalid, expired, or already used.' });
        return res.status(201).json({ display: paired.display });
    }));

    router.patch('/:id', limit(90), auth, route('update display', async (req, res) => {
        const id = idSchema.safeParse(req.params.id);
        if (!id.success) return invalid(res, id.error);
        const body = update.safeParse(req.body);
        if (!body.success) return invalid(res, body.error);
        const { name, mode, items } = body.data;
        const result = await withDisplay(pool, contextFor(req), db => db.query(`
            UPDATE public.paired_displays SET name = COALESCE($4, name), mode = COALESCE($5, mode),
                items = COALESCE($6::jsonb, items)
            WHERE ${ownerMatch} AND id = $3 RETURNING ${displayFields}`,
        [...ownerFor(req), id.data, name ?? null, mode ?? null, items ? JSON.stringify(items) : null]));
        if (!result.rows[0]) return res.status(404).json({ error: 'Display not found.' });
        return res.json({ display: result.rows[0] });
    }));

    router.delete('/:id', limit(90), auth, route('remove display', async (req, res) => {
        const id = idSchema.safeParse(req.params.id);
        if (!id.success) return invalid(res, id.error);
        const removed = await withDisplay(pool, contextFor(req), db => db.query(`
            DELETE FROM public.paired_displays WHERE ${ownerMatch} AND id = $3 RETURNING id`, [...ownerFor(req), id.data]));
        if (!removed.rows.length) return res.status(404).json({ error: 'Display not found.' });
        return res.sendStatus(204);
    }));

    router.post('/:id/presentation', limit(60), auth, route('start presentation', async (req, res) => {
        const id = idSchema.safeParse(req.params.id);
        if (!id.success) return invalid(res, id.error);
        const body = cast.safeParse(req.body);
        if (!body.success) return invalid(res, body.error);
        const sessionId = randomUUID();
        const iceServers = authUrl ? await relayServers(authUrl, req.get('authorization')) : [];
        const result = await withDisplay(pool, contextFor(req), async db => {
            const owned = await db.query<{ online: boolean; busy: boolean | null }>(`
                SELECT last_seen_at > now() - interval '30 seconds' AS online, session_expires_at > now() AS busy
                FROM public.paired_displays WHERE ${ownerMatch} AND id = $3 FOR UPDATE`, [...ownerFor(req), id.data]);
            if (!owned.rows[0]) return 'missing';
            if (owned.rows[0].busy) return 'busy';
            if (!owned.rows[0].online) return 'offline';
            await db.query(`
                UPDATE public.paired_displays SET session_id = $4, offer = $5, answer = NULL,
                    ice_servers = $6, session_expires_at = now() + interval '45 seconds'
                WHERE ${ownerMatch} AND id = $3`,
            [...ownerFor(req), id.data, sessionId, JSON.stringify(body.data.offer), JSON.stringify(iceServers)]);
            return 'started';
        });
        if (result === 'missing') return res.status(404).json({ error: 'Display not found.' });
        if (result === 'busy') return res.status(409).json({ error: 'This display already has an active presentation.' });
        if (result === 'offline') return res.status(409).json({ error: 'This display is offline.' });
        return res.status(201).json({ id: sessionId });
    }));

    router.get('/:id/presentation', limit(1200), auth, route('sync presentation', async (req, res) => {
        const ids = z.object({ display: idSchema, expected: idSchema.optional() }).safeParse({ display: req.params.id, expected: req.query.id });
        if (!ids.success) return invalid(res, ids.error);
        const result = await withDisplay(pool, contextFor(req), async db => {
            const { display, expected } = ids.data;
            if (expected) await db.query(`
                UPDATE public.paired_displays SET session_expires_at = now() + interval '45 seconds'
                WHERE ${ownerMatch} AND id = $3 AND session_id = $4
                AND session_expires_at BETWEEN now() AND now() + interval '32 seconds'`, [...ownerFor(req), display, expected]);
            return db.query<DisplaySessionRow>(`
                SELECT ${sessionFields} FROM public.paired_displays
                WHERE ${ownerMatch} AND id = $3 AND ($4::uuid IS NULL OR session_id = $4)`,
            [...ownerFor(req), display, expected ?? null]);
        });
        if (!result.rows[0]) return res.status(404).json({ error: 'Display or presentation not found.' });
        return res.json({ session: session(result.rows[0], false) });
    }));

    router.delete('/:id/presentation', limit(90), auth, route('stop presentation', async (req, res) => {
        const ids = z.object({ display: idSchema, expected: idSchema.optional() }).safeParse({ display: req.params.id, expected: req.query.id });
        if (!ids.success) return invalid(res, ids.error);
        const result = await withDisplay(pool, contextFor(req), db => db.query(`
            UPDATE public.paired_displays SET ${clearSession}
            WHERE ${ownerMatch} AND id = $3 AND ($4::uuid IS NULL OR session_id = $4) RETURNING id`,
        [...ownerFor(req), ids.data.display, ids.data.expected ?? null]));
        if (!result.rows.length) return res.status(404).json({ error: 'Display or presentation not found.' });
        return res.sendStatus(204);
    }));
    return router;
}
