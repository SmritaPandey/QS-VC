import { createPortal } from 'react-dom';
import SelectionInput from './SelectionInput';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getToken } from '../lib/session';
import type { MeetingComposite } from '../lib/meeting-recorder';
import '../styles/meeting-live-streaming.css';

export type LiveProvider = 'youtube' | 'facebook';
type Readiness = {
    state: 'checking' | 'ready' | 'unavailable';
    code?: string;
    message?: string;
    requiredPlan?: string;
};
type Props = {
    container: HTMLElement | null; onClosePanel: () => void; meetingCode: string; isHost: boolean; connected: boolean; e2eeRequired: boolean;
    onDisableE2EE?: () => Promise<void>;
    disableE2EEReason?: string;
    onRequestUpgrade?: () => void;
    createComposite: () => MeetingComposite;
    onNotice: (message: string) => void;
    onStreamingChange: (state: { active: boolean; provider: LiveProvider }) => Promise<void>;
};

const PROVIDER_META: Record<LiveProvider, {
    label: string;
    placeholder: string;
    hosts: readonly string[];
    prefix: string;
    guide: string;
}> = {
    youtube: {
        label: 'YouTube',
        placeholder: 'rtmps://a.rtmps.youtube.com/live2/xxxx-xxxx-xxxx',
        hosts: ['a.rtmps.youtube.com', 'b.rtmps.youtube.com'],
        prefix: '/live2/',
        guide: 'In YouTube Studio → Go Live → Stream, copy the RTMPS Stream URL and append /<stream-key>.',
    },
    facebook: {
        label: 'Facebook',
        placeholder: 'rtmps://live-api-s.facebook.com:443/rtmp/FB-xxxx',
        hosts: ['live-api-s.facebook.com', 'rtmp-api.facebook.com'],
        prefix: '/rtmp/',
        guide: 'In Facebook Live Producer, copy the Server URL and append your Persistent Stream Key after /rtmp/.',
    },
};

export function liveStreamsBase(recordingEnvUrl = import.meta.env.VITE_RECORDING_URL || ''): string {
    const trimmed = String(recordingEnvUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) return '';
    return trimmed.endsWith('/api/recordings') ? trimmed.slice(0, -'/api/recordings'.length) : trimmed;
}

export function validateLiveDestination(provider: LiveProvider, rawValue: string): { valid: boolean; message?: string } {
    const value = rawValue.trim();
    if (!value) return { valid: false };
    if (value.length > 2048 || /[\s\\]/.test(value)) {
        return { valid: false, message: 'Remove spaces or backslashes from the RTMPS URL.' };
    }
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'rtmps:') {
            return { valid: false, message: 'Use a secure rtmps:// address (not rtmp:// or https://).' };
        }
        const meta = PROVIDER_META[provider];
        if (!meta.hosts.includes(parsed.hostname)) {
            return {
                valid: false,
                message: provider === 'youtube'
                    ? 'Use YouTube’s RTMPS ingest host (a.rtmps.youtube.com or b.rtmps.youtube.com).'
                    : 'Use Facebook’s RTMPS ingest host (live-api-s.facebook.com or rtmp-api.facebook.com).',
            };
        }
        if (parsed.port && parsed.port !== '443') {
            return { valid: false, message: 'RTMPS destinations must use the default TLS port 443.' };
        }
        if (parsed.username || parsed.password || parsed.hash) {
            return { valid: false, message: 'Place your stream key in the URL path, not as URL credentials or a fragment.' };
        }
        if (!parsed.pathname.startsWith(meta.prefix) || parsed.pathname.length <= meta.prefix.length) {
            return {
                valid: false,
                message: `Append your stream key after ${meta.prefix} at the end of the URL.`,
            };
        }
        return { valid: true };
    } catch {
        return { valid: false, message: `Enter a full ${PROVIDER_META[provider].label} RTMPS URL starting with rtmps://.` };
    }
}

export function formatBroadcastTimer(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    const hrs = Math.floor(mins / 60);
    if (hrs > 0) return `${hrs}:${String(mins % 60).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function supportedBroadcastMime(): string | undefined {
    if (typeof MediaRecorder === 'undefined') return undefined;
    return ['video/webm;codecs=vp8,opus', 'video/webm'].find(type => MediaRecorder.isTypeSupported(type));
}

/** The host explicitly authorizes decoded meeting media to leave for the chosen public platform. */
export default function MeetingLiveStreaming({
    container, onClosePanel, meetingCode, isHost, connected, e2eeRequired,
    onDisableE2EE, disableE2EEReason, onRequestUpgrade, createComposite, onNotice, onStreamingChange,
}: Props) {
    const apiBase = liveStreamsBase();
    const [providers, setProviders] = useState<LiveProvider[]>(['youtube', 'facebook']);
    const [provider, setProvider] = useState<LiveProvider>('youtube');
    const [readiness, setReadiness] = useState<Readiness>({ state: 'checking' });
    const [configurationAttempt, setConfigurationAttempt] = useState(0);
    const [destination, setDestination] = useState('');
    const [showDestination, setShowDestination] = useState(false);
    const [consent, setConsent] = useState(false);
    const [e2eeConsent, setE2eeConsent] = useState(false);
    const [e2eeSwitching, setE2eeSwitching] = useState(false);
    const [phase, setPhase] = useState<'idle' | 'starting' | 'sending' | 'stopped' | 'error'>('idle');
    const [elapsedSeconds, setElapsedSeconds] = useState(0);
    const [error, setError] = useState('');
    const resources = useRef<{ socket?: WebSocket; recorder?: MediaRecorder; composite?: MeetingComposite; announced?: LiveProvider; deadline?: number }>({});
    const revision = useRef(0);
    const starting = useRef(false);
    const retriedActivation = useRef(false);
    const change = useRef(onStreamingChange); change.current = onStreamingChange;
    const mounted = useRef(true);
    const stop = useCallback((failure?: string) => {
        revision.current++; starting.current = false;
        const current = resources.current; resources.current = {};
        window.clearTimeout(current.deadline);
        if (current.recorder && current.recorder.state !== 'inactive') current.recorder.stop();
        current.composite?.stop();
        if (current.socket) { current.socket.onclose = null; current.socket.onerror = null; current.socket.onmessage = null; current.socket.close(); }
        if (current.announced) void change.current({ active: false, provider: current.announced }).catch(() => {});
        if (mounted.current) { setPhase(previous => failure ? 'error' : previous === 'idle' ? 'idle' : 'stopped'); if (failure) setError(failure); }
    }, []);
    useEffect(() => {
        mounted.current = true;
        const leave = () => stop();
        window.addEventListener('pagehide', leave);
        return () => { mounted.current = false; window.removeEventListener('pagehide', leave); stop(); };
    }, [stop]);
    useEffect(() => { if (!isHost || !connected || e2eeRequired) stop(); }, [isHost, connected, e2eeRequired, stop]);
    useEffect(() => {
        if (phase !== 'sending') {
            setElapsedSeconds(0);
            return;
        }
        const startedAt = Date.now();
        const timer = window.setInterval(() => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
        return () => window.clearInterval(timer);
    }, [phase]);
    useEffect(() => {
        setReadiness({ state: 'checking' });
        if (!isHost || !connected || e2eeRequired) return;
        const controller = new AbortController();
        let retryTimer: number | undefined;
        const token = getToken();
        if (!token) {
            setReadiness({
                state: 'unavailable',
                code: 'UNAUTHENTICATED',
                message: 'Sign in as the meeting host to check broadcast access and start streaming.',
            });
            return;
        }
        fetch(`${apiBase}/api/live-streams/${encodeURIComponent(meetingCode)}`, {
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        }).then(async response => {
            const result = await response.json().catch(() => ({} as Record<string, any>));
            if (controller.signal.aborted) return;
            if (!response.ok) {
                if (response.status === 409 && result?.code === 'MEETING_NOT_ACTIVE' && !retriedActivation.current) {
                    retriedActivation.current = true;
                    retryTimer = window.setTimeout(() => {
                        if (!controller.signal.aborted) setConfigurationAttempt(value => value + 1);
                    }, 900);
                    return;
                }
                const message = typeof result?.error === 'string' && result.error.trim()
                    ? result.error.trim()
                    : response.status === 404
                        ? 'Save or schedule this meeting under your account to broadcast.'
                        : 'Broadcast is unavailable. Check that you have recording access and the server encoder is running.';
                setReadiness({
                    state: 'unavailable',
                    code: typeof result?.code === 'string' ? result.code : undefined,
                    requiredPlan: typeof result?.requiredPlan === 'string' ? result.requiredPlan : undefined,
                    message,
                });
                return;
            }
            retriedActivation.current = false;
            const choices = Array.isArray(result.providers)
                ? result.providers.filter((value: string): value is LiveProvider => value === 'youtube' || value === 'facebook')
                : [];
            if (choices.length) {
                setProviders(choices);
                setProvider(prev => choices.includes(prev) ? prev : choices[0]);
            }
            if (result.encoderAvailable === true && choices.length > 0) {
                setReadiness({ state: 'ready' });
            } else {
                setReadiness({
                    state: 'unavailable',
                    code: typeof result.encoderReason === 'string' ? result.encoderReason : 'encoder_unavailable',
                    message: typeof result.message === 'string' && result.message.trim()
                        ? result.message.trim()
                        : 'Broadcast is unavailable. Check that you have recording access and the server encoder is running.',
                });
            }
        }).catch(() => {
            if (!controller.signal.aborted) {
                setReadiness({
                    state: 'unavailable',
                    code: 'SERVICE_UNREACHABLE',
                    message: 'Could not reach the recording and broadcast server. Verify that the recording service is running and select Check again.',
                });
            }
        });
        return () => {
            window.clearTimeout(retryTimer);
            controller.abort();
        };
    }, [apiBase, meetingCode, isHost, connected, e2eeRequired, configurationAttempt]);
    useEffect(() => {
        if (e2eeRequired) {
            setDestination('');
            setShowDestination(false);
            setConsent(false);
            setE2eeConsent(false);
        } else if (!container && phase !== 'starting' && phase !== 'sending') {
            setConsent(false);
        }
    }, [container, e2eeRequired, phase]);

    const destinationCheck = validateLiveDestination(provider, destination);
    const configured = readiness.state === 'ready';

    async function start() {
        const trimmedUrl = destination.trim();
        if (starting.current || phase === 'starting' || phase === 'sending' || !trimmedUrl || !consent || !configured || !isHost || !connected || e2eeRequired) return;
        if (!destinationCheck.valid) {
            setError(destinationCheck.message || 'Enter a valid RTMPS URL including your stream key.');
            return;
        }
        const mimeType = supportedBroadcastMime();
        if (!mimeType) { setError('This browser cannot broadcast WebM video. Use a supported desktop browser.'); return; }
        starting.current = true;
        const currentRevision = ++revision.current;
        setPhase('starting'); setError('');
        const active = () => mounted.current && revision.current === currentRevision;
        try {
            const response = await fetch(`${apiBase}/api/live-streams/${encodeURIComponent(meetingCode)}/session`, {
                method: 'POST', headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ provider, consent: true, destination: trimmedUrl }), signal: AbortSignal.timeout(8000),
            });
            const payload = await response.json().catch(() => ({} as Record<string, any>));
            if (response.status === 400) {
                if (active()) {
                    setConsent(false);
                    stop(typeof payload?.error === 'string' ? payload.error : 'Check the RTMPS URL and stream key, then confirm consent to retry.');
                }
                return;
            }
            if (!response.ok) {
                throw new Error(typeof payload?.error === 'string' && payload.error ? payload.error : 'The broadcast could not start. Check host access and the server configuration.');
            }
            if (!active()) return;
            if (typeof payload.ticket !== 'string' || payload.socketPath !== '/api/live-streams/socket') throw new Error('Invalid broadcast session.');
            // Clear the sensitive URL once the server accepts the session ticket.
            setDestination(''); setShowDestination(false); setConsent(false);
            // Await the authorized room-wide indicator before any external media can be sent.
            resources.current.announced = provider;
            await change.current({ active: true, provider });
            if (!active()) { void change.current({ active: false, provider }).catch(() => {}); return; }
            resources.current.deadline = window.setTimeout(() => { if (active()) stop('The broadcast did not start in time. Check the provider configuration.'); }, 20000);
            const url = new URL(apiBase || window.location.origin); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            url.pathname = payload.socketPath; url.search = ''; url.hash = '';
            const socket = new WebSocket(url);
            resources.current.socket = socket;
            socket.onopen = () => { if (active()) socket.send(JSON.stringify({ ticket: payload.ticket })); else socket.close(); };
            socket.onerror = () => { if (active()) stop('Broadcast WebSocket connection failed. Check proxy / server port 4004.'); };
            socket.onclose = event => { if (active()) stop(event.reason || 'Broadcast connection closed. Check your stream key and provider dashboard before restarting.'); };
            socket.onmessage = event => {
                if (!active()) return;
                try {
                    const message = JSON.parse(event.data);
                    if (message.status === 'error' || message.status === 'stopped') {
                        stop(typeof message.reason === 'string' && message.reason ? message.reason : 'Broadcast stopped. Check the provider dashboard.');
                        return;
                    }
                    if (message.status === 'sending') { window.clearTimeout(resources.current.deadline); setPhase('sending'); return; }
                    if (message.status !== 'ready' || resources.current.recorder) return;
                    const composite = createComposite(); resources.current.composite = composite;
                    const recorder = new MediaRecorder(composite.stream, { mimeType, videoBitsPerSecond: 1600000, audioBitsPerSecond: 128000 });
                    resources.current.recorder = recorder;
                    recorder.ondataavailable = data => {
                        if (!active() || !data.data.size || socket.readyState !== WebSocket.OPEN) return;
                        if (data.data.size > 2 * 1024 * 1024 || socket.bufferedAmount + data.data.size > 4 * 1024 * 1024) { stop('Broadcast connection cannot keep up. Try again on a faster connection.'); return; }
                        socket.send(data.data);
                    };
                    recorder.onerror = () => stop('The browser stopped encoding the broadcast.');
                    recorder.onstop = () => { if (active()) stop(); };
                    recorder.start(1000);
                } catch { stop('The broadcast could not continue. Your meeting continues.'); }
            };
        } catch (err) {
            if (active()) stop(err instanceof Error && err.message ? err.message : 'The broadcast could not start. Check host access and try entering the URL again.');
        }
        finally { if (active()) starting.current = false; }
    }
    if (!isHost || !container) return null;
    const running = phase === 'starting' || phase === 'sending';
    const providerMeta = PROVIDER_META[provider];
    const badgeClass = phase === 'sending' ? 'is-live' : phase === 'starting' ? 'is-starting' : e2eeRequired ? 'is-e2ee' : readiness.state === 'ready' ? 'is-ready' : 'is-warn';
    const badgeText = phase === 'sending'
        ? `LIVE · ${formatBroadcastTimer(elapsedSeconds)}`
        : phase === 'starting'
            ? 'Connecting…'
            : e2eeRequired
                ? 'E2EE active'
                : readiness.state === 'checking'
                    ? 'Checking…'
                    : readiness.state === 'ready'
                        ? 'Ready'
                        : 'Action needed';

    return createPortal(<section className="meeting-live-streaming" aria-labelledby="live-streaming-title" onKeyDown={event => { if (event.key === 'Escape') onClosePanel(); }}>
        <div className="meeting-live-head">
            <h3 id="live-streaming-title">Broadcast meeting</h3>
            <span className={`meeting-live-pill ${badgeClass}`} role="status">
                {phase === 'sending' && <span className="meeting-live-dot" aria-hidden="true" />}
                {badgeText}
            </span>
        </div>

        {e2eeRequired ? <div className="meeting-live-e2ee-switch">
            <p>Live streaming requires standard transport encryption because YouTube and Facebook need a feed they can decode.</p>
            {onDisableE2EE ? <>
                <p>Instead of ending and recreating this session, you can switch end-to-end encryption off for everyone in this meeting. Audio and video stay encrypted in transit with DTLS-SRTP.</p>
                <label className="meeting-live-consent"><SelectionInput type="checkbox" checked={e2eeConsent} disabled={e2eeSwitching} onChange={event => setE2eeConsent(event.target.checked)} />I have informed participants and want to turn off end-to-end encryption for this meeting so I can broadcast.</label>
                <button type="button" className="meeting-live-primary" disabled={!connected || !e2eeConsent || e2eeSwitching} onClick={() => {
                    setE2eeSwitching(true);
                    setError('');
                    void onDisableE2EE().catch(err => {
                        if (mounted.current) setError(err instanceof Error ? err.message : 'Could not turn off end-to-end encryption. Try again.');
                    }).finally(() => { if (mounted.current) setE2eeSwitching(false); });
                }}>{e2eeSwitching ? 'Turning off end-to-end encryption…' : 'Turn off end-to-end encryption to broadcast'}</button>
                <p className="meeting-live-e2ee-alt">Prefer to keep end-to-end encryption on? Eligible hosts can still record locally to their device.</p>
                {error && <p className="meeting-live-alert" role="alert">{error}</p>}
            </> : <>
                <p>Unavailable in end-to-end encrypted meetings.{disableE2EEReason ? ` ${disableE2EEReason}` : ''}</p>
                <p className="meeting-live-e2ee-alt">Eligible hosts can still record locally to their device.</p>
            </>}
        </div> : <>
            <p className="meeting-live-intro">Send this meeting’s visible video and audio to your YouTube or Facebook destination. Enter a new RTMPS URL for each broadcast.</p>

            {readiness.state === 'checking' ? (
                <div className="meeting-live-status-card" role="status">
                    <span className="mi mi-sm meeting-spin" aria-hidden="true">progress_activity</span>
                    <span>Checking host access and server encoder readiness…</span>
                </div>
            ) : !configured ? (
                <div className="meeting-live-diagnostic-card">
                    <p className="meeting-live-diagnostic-title" role="status">
                        <span className="mi mi-sm" aria-hidden="true">info</span>
                        <span>{readiness.code === 'UPGRADE_REQUIRED' ? 'Plan upgrade required for broadcasting' : 'Broadcast setup needs attention'}</span>
                    </p>
                    <p className="meeting-live-diagnostic-copy">{readiness.message || 'Broadcast is unavailable. Check that you have recording access and the server encoder is running.'}</p>
                    <div className="meeting-live-diagnostic-actions">
                        {readiness.code === 'UPGRADE_REQUIRED' && onRequestUpgrade && (
                            <button type="button" className="meeting-live-primary" onClick={() => onRequestUpgrade()}>
                                Upgrade plan ({readiness.requiredPlan ? readiness.requiredPlan.charAt(0).toUpperCase() + readiness.requiredPlan.slice(1) : 'Basic'}+)
                            </button>
                        )}
                        <button type="button" className="meeting-live-secondary" disabled={!connected} onClick={() => setConfigurationAttempt(value => value + 1)}>
                            <span className="mi mi-sm" aria-hidden="true">refresh</span>
                            Check again
                        </button>
                    </div>
                </div>
            ) : running ? (
                <div className="meeting-live-active-card" role="status">
                    <div className="meeting-live-active-meta">
                        <strong>{phase === 'starting' ? 'Connecting to encoder…' : `Streaming to ${providerMeta.label}`}</strong>
                        <span>{phase === 'starting' ? 'Preparing 720p video and mixed meeting audio.' : 'Sending media to the provider. Confirm public visibility in its live dashboard.'}</span>
                    </div>
                    <div className="meeting-live-scope-chips" aria-label="Broadcast output details">
                        <span>720p · 25 fps</span>
                        <span>Mixed audio</span>
                        <span>RTMPS TLS</span>
                    </div>
                    <button type="button" className="meeting-live-stop" onClick={() => { stop(); onNotice('Broadcast output stopped. Check the provider dashboard to confirm its public status.'); }}>
                        <span className="mi mi-sm" aria-hidden="true">stop_circle</span>
                        Stop broadcast output
                    </button>
                </div>
            ) : (
                <>
                    <div className="meeting-live-providers" role="radiogroup" aria-label="Broadcast destination">
                        {providers.map(value => {
                            const selected = provider === value;
                            return (
                                <button
                                    key={value}
                                    type="button"
                                    role="radio"
                                    aria-checked={selected}
                                    className={`meeting-live-provider-btn ${selected ? 'is-selected' : ''}`}
                                    disabled={running}
                                    onClick={() => {
                                        if (provider === value) return;
                                        setProvider(value);
                                        setError('');
                                        setConsent(false);
                                    }}
                                >
                                    <span className="mi mi-sm" aria-hidden="true">{value === 'youtube' ? 'smart_display' : 'public'}</span>
                                    <span>{PROVIDER_META[value].label}</span>
                                </button>
                            );
                        })}
                    </div>

                    <div className="meeting-live-field">
                        <div className="meeting-live-field-head">
                            <label htmlFor="meeting-live-url">RTMPS URL including stream key</label>
                            <button
                                type="button"
                                className="meeting-live-peek-btn"
                                aria-label={showDestination ? 'Hide RTMPS URL' : 'Show RTMPS URL'}
                                aria-pressed={showDestination}
                                onClick={() => setShowDestination(v => !v)}
                            >
                                <span className="mi mi-sm" aria-hidden="true">{showDestination ? 'visibility_off' : 'visibility'}</span>
                                <span>{showDestination ? 'Hide' : 'Show'}</span>
                            </button>
                        </div>
                        <input
                            id="meeting-live-url"
                            type={showDestination ? 'text' : 'password'}
                            placeholder={providerMeta.placeholder}
                            aria-describedby="live-streaming-url-help"
                            aria-invalid={destination.trim() ? !destinationCheck.valid : undefined}
                            value={destination}
                            maxLength={2048}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={running}
                            onChange={event => {
                                setDestination(event.target.value);
                                setError('');
                                setConsent(false);
                            }}
                        />
                        <p id="live-streaming-url-help" className="meeting-live-help">
                            {destination.trim() && !destinationCheck.valid && destinationCheck.message
                                ? <span className="meeting-live-inline-error">{destinationCheck.message}</span>
                                : providerMeta.guide}
                        </p>
                    </div>

                    <div className="meeting-live-scope-chips" aria-label="What viewers see">
                        <span>Visible video tiles &amp; screen share</span>
                        <span>Mixed room audio</span>
                        <span>Cleared after start</span>
                    </div>

                    <label className="meeting-live-consent">
                        <SelectionInput type="checkbox" checked={consent} disabled={running} onChange={event => setConsent(event.target.checked)} />
                        <span>I have informed participants and authorize sending meeting audio and video to {providerMeta.label}.</span>
                    </label>

                    <button
                        type="button"
                        className="meeting-live-primary"
                        disabled={!connected || !destination.trim() || !destinationCheck.valid || !consent || running}
                        onClick={() => { void start(); }}
                    >
                        <span className="mi mi-sm" aria-hidden="true">live_tv</span>
                        Start broadcast output
                    </button>
                </>
            )}

            {phase === 'stopped' && !error && <p className="meeting-live-status-note" role="status">Broadcast output stopped.</p>}
            {error && <p className="meeting-live-alert" role="alert">{error}</p>}
            <p className="meeting-live-footnote">The provider may require a separate Go live action. Closing or leaving this meeting stops this browser’s broadcast output.</p>
        </>}
    </section>, container);
}
