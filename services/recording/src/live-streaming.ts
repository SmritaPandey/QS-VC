import express, { type Request, type Response, type NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Server } from 'node:http';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { FEATURE_MIN_PLAN } from '../../../shared/entitlements.cjs';

export type LiveProvider = 'youtube' | 'facebook' | 'custom';
type Identity = { sub: string; tenantId: string };
type Meeting = { hostId: string | null; status: string; settings?: { allowRecording?: boolean; recording_allowed?: boolean; e2eeRequired?: boolean } };
type DiagnoseResult =
    | { ok: true; user: Identity }
    | { ok: false; status: number; code: string; error: string; extra?: Record<string, unknown> };
type Dependencies = {
    authenticate: (authorization: string) => Promise<Identity | null>;
    authorizeFeature: (authorization: string | undefined, feature: string) => Promise<'allow' | 'deny' | 'unauthorized'>;
    meeting: (code: string, authorization: string | undefined) => Promise<Meeting | null>;
    environment?: NodeJS.ProcessEnv;
    encoderAvailable?: () => boolean;
    startEncoder?: (destination: string) => ChildProcessWithoutNullStreams;
};
type Ticket = { code: string; provider: LiveProvider; destination: string; authorization: string; user: Identity; expires: number };
const CHUNK_LIMIT = 2 * 1024 * 1024, BUFFER_LIMIT = 4 * 1024 * 1024;
const CODE = /^[A-Z0-9-]{1,30}$/;

function allowedOriginSet(environment: NodeJS.ProcessEnv): Set<string> {
    const list = (environment.CORS_ORIGINS || 'http://localhost:5173')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean);
    if (environment.WEB_URL) {
        try { list.push(new URL(environment.WEB_URL.trim()).origin); } catch { /* ignore invalid WEB_URL */ }
    }
    if (!environment.CORS_ORIGINS && environment.NODE_ENV !== 'production') {
        list.push('http://127.0.0.1:5173');
    }
    return new Set(list);
}

function isPrivateOrBlockedHost(rawHost: string): boolean {
    const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
        return true;
    }
    const ipType = isIP(host);
    if (ipType === 4) {
        const parts = host.split('.').map(Number);
        if (parts.length !== 4 || parts.some(Number.isNaN)) return true;
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a >= 224) return true;
        return false;
    }
    if (ipType === 6) {
        if (host === '::' || host === '::1') return true;
        if (/^(fc|fd|fe8|fe9|fea|feb)/i.test(host)) return true;
        if (host.startsWith('::ffff:')) {
            const mapped = host.slice('::ffff:'.length);
            return isPrivateOrBlockedHost(mapped);
        }
        return false;
    }
    return !host.includes('.');
}

/** Accept documented provider hosts or a public custom TLS RTMPS ingest destination. */
export function liveDestination(provider: LiveProvider, value: unknown): string | null {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed || trimmed.length > 2048 || /[\s\\]/.test(trimmed) || /(?:^|\/)\.\.(?:\/|$|[?#])/.test(trimmed)) return null;
    try {
        const url = new URL(trimmed);
        if (url.protocol !== 'rtmps:' || url.username || url.password || url.hash) return null;
        if (/(?:^|\/)\.\.(?:\/|$)/.test(url.pathname)) return null;
        if (provider === 'custom') {
            if (isPrivateOrBlockedHost(url.hostname)) return null;
            if (!url.pathname || url.pathname === '/' || url.pathname.length < 2) return null;
            return url.href;
        }
        const hosts = provider === 'youtube'
            ? ['a.rtmps.youtube.com', 'b.rtmps.youtube.com', 'x.rtmps.youtube.com']
            : ['live-api-s.facebook.com', 'live-api-a.facebook.com', 'rtmp-api.facebook.com'];
        const prefix = provider === 'youtube' ? '/live2/' : '/rtmp/';
        if (!hosts.includes(url.hostname) || (url.port && url.port !== '443')
            || !url.pathname.startsWith(prefix) || url.pathname.length <= prefix.length) return null;
        return url.href;
    } catch { return null; }
}
export function encoderArguments(destination: string): string[] {
    return ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts', '-protocol_whitelist', 'pipe', '-f', 'webm', '-i', 'pipe:0',
        '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-r', '25', '-g', '50',
        '-b:v', '2500k', '-maxrate', '2500k', '-bufsize', '5000k', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
        '-f', 'flv', '-flvflags', 'no_duration_filesize', '-progress', 'pipe:1', '-tls_verify', '1', destination];
}

export function createLiveStreaming(dependencies: Dependencies) {
    const environment = dependencies.environment || process.env;
    const enabled = environment.QSVC_LIVE_STREAMING_ENABLED !== 'false';
    const executable = environment.FFMPEG_PATH || 'ffmpeg';
    const available = dependencies.encoderAvailable || (() => {
        const result = spawnSync(executable, ['-version'], { timeout: 1500, maxBuffer: 16384, stdio: 'ignore' });
        return !result.error && result.status === 0;
    });
    const startEncoder = dependencies.startEncoder || ((destination: string) => spawn(executable, encoderArguments(destination), {
        shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: environment.PATH, LANG: 'C', ...(environment.SSL_CERT_FILE ? { SSL_CERT_FILE: environment.SSL_CERT_FILE } : {}) },
    }));
    const router = express.Router();
    const tickets = new Map<string, Ticket>();
    const sessions = new Map<string, () => void>();
    const wss = new WebSocketServer({ noServer: true, maxPayload: CHUNK_LIMIT, perMessageDeflate: false });
    const origins = allowedOriginSet(environment);
    const key = (ticket: Ticket) => `${ticket.user.tenantId}:${ticket.code}`;
    const prune = () => { for (const [token, ticket] of tickets) if (ticket.expires <= Date.now()) tickets.delete(token); };

    async function diagnose(code: string, authorization: string | undefined): Promise<DiagnoseResult> {
        if (!CODE.test(code)) {
            return { ok: false, status: 400, code: 'INVALID_MEETING_CODE', error: 'Invalid meeting code.' };
        }
        if (!authorization?.startsWith('Bearer ')) {
            return { ok: false, status: 401, code: 'UNAUTHENTICATED', error: 'Sign in as the meeting host to live stream this meeting.' };
        }
        const user = await dependencies.authenticate(authorization);
        if (!user?.sub || !user.tenantId) {
            return { ok: false, status: 401, code: 'UNAUTHENTICATED', error: 'Your session expired. Sign in again to live stream.' };
        }
        const access = await dependencies.authorizeFeature(authorization, 'cloud_recording');
        if (access === 'unauthorized') {
            return { ok: false, status: 401, code: 'UNAUTHENTICATED', error: 'Your session expired. Sign in again to live stream.' };
        }
        if (access !== 'allow') {
            return {
                ok: false,
                status: 403,
                code: 'UPGRADE_REQUIRED',
                error: 'Your current plan does not include live streaming and cloud recording access.',
                extra: { feature: 'cloud_recording', requiredPlan: FEATURE_MIN_PLAN.cloud_recording },
            };
        }
        const meeting = await dependencies.meeting(code, authorization);
        if (!meeting) {
            return { ok: false, status: 404, code: 'MEETING_NOT_FOUND', error: 'Save or schedule this meeting under your account to live stream it.' };
        }
        if (meeting.hostId !== user.sub) {
            return { ok: false, status: 403, code: 'HOST_ONLY', error: 'Only the signed-in meeting host who created this room can live stream.' };
        }
        if (meeting.settings?.e2eeRequired) {
            return { ok: false, status: 409, code: 'E2EE_REQUIRED', error: 'Turn off end-to-end encryption in this meeting before broadcasting.' };
        }
        if (meeting.settings?.allowRecording === false || meeting.settings?.recording_allowed === false) {
            return { ok: false, status: 403, code: 'RECORDING_DISABLED', error: 'Recording and live broadcasting are turned off for this meeting.' };
        }
        if (meeting.status === 'ended' || meeting.status === 'cancelled') {
            return { ok: false, status: 409, code: 'MEETING_ENDED', error: 'This meeting has already ended or been cancelled.' };
        }
        if (meeting.status !== 'active') {
            return {
                ok: false,
                status: 409,
                code: 'MEETING_NOT_ACTIVE',
                error: 'Waiting for the meeting session to register as active. Select Check again in a moment.',
                extra: { meetingStatus: meeting.status },
            };
        }
        return { ok: true, user };
    }
    async function verify(code: string, authorization: string | undefined): Promise<Identity | null> {
        const result = await diagnose(code, authorization);
        return result.ok ? result.user : null;
    }

    const route = (handler: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => { void handler(req, res).catch(next); };
    router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
    router.use(rateLimit({ windowMs: 60000, max: 30, standardHeaders: true, legacyHeaders: false }));
    router.use(express.json({ limit: '8kb', strict: true }));
    router.get('/:meetingCode', route(async (req, res) => {
        const check = await diagnose(String(req.params.meetingCode).toUpperCase(), req.headers.authorization);
        if (!check.ok) return res.status(check.status).json({ code: check.code, error: check.error, ...(check.extra || {}) });
        const encoderReady = available();
        const encoderAvailable = enabled && encoderReady;
        return res.json({
            providers: ['youtube', 'facebook', 'custom'],
            encoderAvailable,
            ...(!encoderAvailable ? {
                encoderReason: !enabled ? 'disabled' : 'missing_encoder',
                message: !enabled
                    ? 'Live streaming is turned off by server policy (QSVC_LIVE_STREAMING_ENABLED=false).'
                    : 'The server video encoder (FFmpeg) is unavailable on the recording service.',
            } : {}),
        });
    }));
    router.post('/:meetingCode/session', route(async (req, res) => {
        const code = String(req.params.meetingCode).toUpperCase(), authorization = req.headers.authorization;
        const check = await diagnose(code, authorization);
        if (!check.ok || !authorization) {
            if (!check.ok) return res.status(check.status).json({ code: check.code, error: check.error, ...(check.extra || {}) });
            return res.status(401).json({ code: 'UNAUTHENTICATED', error: 'Sign in as the meeting host to live stream.' });
        }
        const user = check.user;
        const provider = req.body?.provider;
        if (!['youtube', 'facebook', 'custom'].includes(provider) || req.body?.consent !== true || Object.keys(req.body).some(field => !['provider', 'consent', 'destination'].includes(field))) return res.status(400).json({ error: 'Choose a provider and confirm external broadcasting.' });
        const destination = liveDestination(provider, req.body.destination);
        if (!destination) return res.status(400).json({ error: 'Enter the full RTMPS URL, including the stream key, for the selected provider.' });
        if (!enabled || !available()) {
            return res.status(503).json({
                code: !enabled ? 'ENCODER_DISABLED' : 'ENCODER_MISSING',
                error: !enabled ? 'Live streaming is turned off by server policy (QSVC_LIVE_STREAMING_ENABLED=false).' : 'The FFmpeg video encoder is unavailable on the recording server.',
            });
        }
        prune();
        const ticket: Ticket = { code, provider, destination, authorization, user, expires: Date.now() + 30000 };
        if (sessions.has(key(ticket)) || [...tickets.values()].some(item => key(item) === key(ticket))) return res.status(409).json({ error: 'A broadcast for this meeting is already starting or running.' });
        if (tickets.size + sessions.size >= 2) return res.status(503).json({ error: 'Broadcast encoders are busy. Try again later.' });
        const token = randomBytes(32).toString('base64url');
        tickets.set(token, ticket);
        setTimeout(() => tickets.delete(token), 30000).unref();
        return res.status(201).json({ ticket: token, socketPath: '/api/live-streams/socket', expiresIn: 30 });
    }));
    router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => { void error; res.status(503).json({ code: 'SERVICE_UNAVAILABLE', error: 'Broadcast service unavailable.' }); });

    wss.on('connection', ws => {
        let ticket: Ticket | undefined, encoder: ChildProcessWithoutNullStreams | undefined, stopped = false, firstChunk = true, lastInput = Date.now();
        let windowStart = Date.now(), received = 0, sentProgress = false, validating = false, authenticated = false;
        let health: ReturnType<typeof setInterval> | undefined, duration: ReturnType<typeof setTimeout> | undefined;
        const send = (status: string, reason?: string) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reason ? { status, reason } : { status })); };
        const handshake = setTimeout(() => stop('Authentication timed out.'), 5000);
        const stop = (reason = 'stopped') => {
            if (stopped) return; stopped = true;
            clearTimeout(handshake); if (health) clearInterval(health); if (duration) clearTimeout(duration);
            if (ticket) sessions.delete(key(ticket));
            encoder?.stdin.destroy(); encoder?.kill('SIGTERM');
            const child = encoder;
            if (child) { const kill = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 2000); kill.unref(); }
            if (ws.readyState === WebSocket.OPEN) {
                const isFailure = reason !== 'stopped';
                send(isFailure ? 'error' : 'stopped', isFailure ? reason : undefined);
                ws.close(isFailure ? 1011 : 1000, reason.slice(0, 120));
            }
        };
        ws.on('close', () => stop()); ws.on('error', () => stop('Broadcast connection failed.'));
        ws.on('message', async (data: RawData, binary: boolean) => {
            try {
                if (!authenticated) {
                    if (validating || binary || (Array.isArray(data) ? data.reduce((sum, part) => sum + part.length, 0) : data.byteLength) > 1024) { stop('Invalid broadcast authentication.'); return; }
                    validating = true;
                    const message = JSON.parse(data.toString());
                    prune(); ticket = typeof message.ticket === 'string' ? tickets.get(message.ticket) : undefined;
                    if (ticket) tickets.delete(message.ticket);
                    if (!ticket || ticket.expires <= Date.now()) { stop('Broadcast session expired.'); return; }
                    const user = await verify(ticket.code, ticket.authorization);
                    if (stopped) return;
                    if (!user || user.sub !== ticket.user.sub || user.tenantId !== ticket.user.tenantId || sessions.has(key(ticket)) || sessions.size >= 2) { stop('Broadcast permission changed.'); return; }
                    sessions.set(key(ticket), () => stop());
                    encoder = startEncoder(ticket.destination); authenticated = true; validating = false; clearTimeout(handshake);
                    // Never log encoder errors: FFmpeg may include the destination stream key.
                    encoder.stderr.resume(); encoder.stdin.on('error', () => stop('Broadcast encoder input failed.'));
                    encoder.on('error', () => stop('Broadcast encoder could not start.'));
                    encoder.on('exit', exitCode => stop(!sentProgress && exitCode !== 0
                        ? 'The destination rejected the stream or closed early. Check your RTMPS stream key and Go Live status.'
                        : 'Broadcast encoder stopped.'));
                    encoder.stdout.on('data', value => {
                        if (!sentProgress && /out_time_(?:us|ms)=[1-9]/.test(String(value))) { sentProgress = true; send('sending'); }
                    });
                    encoder.once('spawn', () => send('ready'));
                    let lastAuthorization = Date.now();
                    health = setInterval(() => {
                        if (Date.now() - lastInput > 15000) { stop('Broadcast input timed out.'); return; }
                        if (Date.now() - lastAuthorization < 30000 || validating) return;
                        validating = true; lastAuthorization = Date.now();
                        void verify(ticket!.code, ticket!.authorization).then(current => {
                            if (!current || current.sub !== ticket!.user.sub || current.tenantId !== ticket!.user.tenantId) stop('Broadcast permission ended.');
                        }).catch(() => stop('Broadcast permission could not be checked.')).finally(() => { validating = false; });
                    }, 5000);
                    duration = setTimeout(() => stop('The four-hour broadcast limit was reached.'), 4 * 60 * 60 * 1000);
                    return;
                }
                if (!binary) { if (data.toString() === 'stop') stop(); else stop('Invalid broadcast message.'); return; }
                const chunk = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
                if (!chunk.length || chunk.length > CHUNK_LIMIT) { stop('Broadcast chunk limit exceeded.'); return; }
                if (Date.now() - windowStart >= 10000) { windowStart = Date.now(); received = 0; }
                received += chunk.length;
                if (received > 10 * 1024 * 1024 || !encoder || encoder.stdin.writableLength + chunk.length > BUFFER_LIMIT) { stop('Broadcast connection cannot keep up.'); return; }
                if (firstChunk && !chunk.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) { stop('A WebM stream is required.'); return; }
                firstChunk = false; lastInput = Date.now(); encoder.stdin.write(chunk);
            } catch { stop('Broadcast could not continue.'); }
        });
    });
    return {
        router,
        attach(server: Server) {
            server.on('upgrade', (req, socket, head) => {
                const reqPath = (req.url || '').split('?')[0];
                if (reqPath !== '/api/live-streams/socket') return;
                if (!req.headers.origin || !origins.has(req.headers.origin)) { socket.destroy(); return; }
                // Unauthenticated sockets have a five-second deadline and no encoder allocation.
                if (wss.clients.size >= 8) { socket.destroy(); return; }
                wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
            });
        },
        close() { tickets.clear(); for (const stop of sessions.values()) stop(); wss.close(); },
    };
}
