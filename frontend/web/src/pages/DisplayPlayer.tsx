import { useEffect, useRef, useState } from 'react';
import BrandLogo from '../components/BrandLogo';
import type { SignageItem } from '../components/SignageEditor';
import {
    activeSignageItems, displayRequest, DisplayRequestError, gatheredDescription, safeSignageSource,
    type DisplayPlayerState, type Presentation,
} from '../lib/displays';
import '../styles/displays.css';

const storageKey = 'qsvc:display-player:v1';

function savedToken(): string {
    try { return localStorage.getItem(storageKey) || ''; }
    catch { return ''; }
}

function SignagePlayback({ items }: { items: SignageItem[] }) {
    const [now, setNow] = useState(Date.now);
    const [currentId, setCurrentId] = useState('');
    const [failed, setFailed] = useState('');
    useEffect(() => {
        const clock = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(clock);
    }, []);

    const active = activeSignageItems(items, now);
    const current = active.find(item => item.id === currentId) ?? active[0];
    const next = active[(active.findIndex(item => item.id === current?.id) + 1) % active.length];
    const source = current?.type !== 'text' && current ? safeSignageSource(current.content) : undefined;
    const mediaKey = current ? `${current.id}:${current.content}` : '';
    const itemFailed = failed === mediaKey;
    const wait = current ? (itemFailed ? 3 : current.seconds) : 0;

    useEffect(() => {
        if (!current || !next || next.id === current.id) return;
        const timer = window.setTimeout(() => {
            setFailed('');
            setCurrentId(next.id);
        }, wait * 1000);
        return () => window.clearTimeout(timer);
    }, [current?.id, next?.id, wait]);

    if (!current) return <div className="display-player-message"><h1>No signage scheduled</h1></div>;
    if (current.type === 'text') return <div className="display-announcement" key={current.id}><h1>{current.content}</h1></div>;
    if (!source || itemFailed) return <div className="display-player-message"><h1>Media unavailable</h1></div>;
    return current.type === 'image'
        ? <img key={mediaKey} className="display-player-media" src={source} referrerPolicy="no-referrer" alt="" onError={() => setFailed(mediaKey)} />
        : <video key={mediaKey} className="display-player-media" src={source} muted autoPlay loop playsInline onError={() => setFailed(mediaKey)} />;
}

function IncomingPresentation({ session, token, muted }: { session: Presentation; token: string; muted: boolean }) {
    const video = useRef<HTMLVideoElement>(null);
    const [state, setState] = useState('Connecting to presenter…');

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        let peer: RTCPeerConnection | undefined;
        let disconnectTimer: number | undefined;
        const videoElement = video.current;
        async function connect() {
            try {
                peer = new RTCPeerConnection({ iceServers: session.iceServers ?? [] });
                const connection = peer;
                const media = new MediaStream();
                connection.ontrack = event => {
                    if (signal.aborted) return;
                    media.addTrack(event.track);
                    if (videoElement) {
                        videoElement.srcObject = media;
                        void videoElement.play().catch(() => undefined);
                    }
                };
                connection.onconnectionstatechange = () => {
                    if (signal.aborted) return;
                    window.clearTimeout(disconnectTimer);
                    if (connection.connectionState === 'connected') setState('');
                    if (connection.connectionState === 'failed') setState('Presentation connection failed');
                    if (connection.connectionState === 'disconnected') {
                        disconnectTimer = window.setTimeout(() => setState('Waiting for the presenter to reconnect…'), 2000);
                    }
                };
                await connection.setRemoteDescription(session.offer);
                await connection.setLocalDescription(await connection.createAnswer());
                const answer = await gatheredDescription(connection, signal);
                await displayRequest('/player/answer', token, {
                    method: 'POST', body: JSON.stringify({ id: session.id, answer }), signal,
                });
            } catch {
                if (!signal.aborted) {
                    peer?.close();
                    setState('Could not connect to the presenter. Ask them to start again.');
                }
            }
        }
        void connect();
        return () => {
            controller.abort();
            window.clearTimeout(disconnectTimer);
            peer?.close();
            if (videoElement) videoElement.srcObject = null;
        };
    }, [session, token]);

    return <>
        <video ref={video} className="display-player-media" autoPlay playsInline muted={muted} aria-label="Wireless presentation" />
        {state && <div className="display-player-message"><h1>{state}</h1></div>}
    </>;
}

export default function DisplayPlayer() {
    const [token, setToken] = useState(savedToken);
    const [player, setPlayer] = useState<DisplayPlayerState>();
    const [session, setSession] = useState<Presentation | null>(null);
    const [waiting, setWaiting] = useState(false);
    const [disconnected, setDisconnected] = useState(false);
    const [muted, setMuted] = useState(true);
    const [error, setError] = useState('');
    const [expired, setExpired] = useState(false);
    const [fullscreen, setFullscreen] = useState(false);
    const [showControls, setShowControls] = useState(true);
    const root = useRef<HTMLElement>(null);

    useEffect(() => {
        const change = () => setFullscreen(document.fullscreenElement === root.current);
        document.addEventListener('fullscreenchange', change);
        return () => document.removeEventListener('fullscreenchange', change);
    }, []);

    useEffect(() => {
        if (!fullscreen || !showControls) return;
        const timer = window.setTimeout(() => setShowControls(false), 3200);
        return () => window.clearTimeout(timer);
    }, [fullscreen, showControls]);

    useEffect(() => {
        if (!token) return;
        const controller = new AbortController();
        let timer: number | undefined;
        let misses = 0;
        async function poll() {
            let delay = 2200;
            try {
                const next = await displayRequest<DisplayPlayerState>('/player', token, { signal: controller.signal });
                if (controller.signal.aborted) return;
                misses = 0;
                if (next.paired && !next.session) delay = 3800;
                setDisconnected(false);
                setExpired(false);
                setError('');
                setPlayer(next);
                setSession(current => current && current.id === next.session?.id ? current : (next.session ?? null));
            } catch (cause) {
                if (controller.signal.aborted) return;
                if (cause instanceof DisplayRequestError && (cause.status === 401 || cause.status === 410)) {
                    try { localStorage.removeItem(storageKey); } catch { /* Storage is unavailable. */ }
                    setPlayer(undefined);
                    setSession(null);
                    setToken('');
                    setExpired(cause.status === 410);
                    setError(cause.status === 401 ? 'This display is no longer paired.' : '');
                    return;
                }
                setDisconnected(true);
                if (++misses >= 3) setSession(null);
            }
            if (!controller.signal.aborted) timer = window.setTimeout(poll, delay);
        }
        void poll();
        return () => { controller.abort(); window.clearTimeout(timer); };
    }, [token]);

    async function enroll() {
        if (waiting) return;
        setWaiting(true);
        setError('');
        try {
            const data = await displayRequest<{ deviceToken: string; code: string; expiresAt: string }>('/enroll', undefined, { method: 'POST', body: '{}' });
            setExpired(false);
            setDisconnected(false);
            setPlayer({ paired: false, code: data.code, expiresAt: data.expiresAt });
            try { localStorage.setItem(storageKey, data.deviceToken); }
            catch { setError('This browser cannot save the pairing. Leave this tab open.'); }
            setToken(data.deviceToken);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not start display pairing.');
        } finally {
            setWaiting(false);
        }
    }

    async function toggleFullscreen() {
        try {
            if (document.fullscreenElement) await document.exitFullscreen();
            else await root.current?.requestFullscreen();
        } catch {
            setError('Full screen is unavailable in this browser.');
        }
    }

    const formattedCode = player?.code?.replace(/^(\w{5})(\w{5})$/, '$1 $2');
    return <main className="display-player" id="main-content" ref={root}
        onPointerMove={() => setShowControls(true)} onFocus={() => setShowControls(true)} onKeyDown={() => setShowControls(true)}>
        {player?.paired ? <>
            {session ? <IncomingPresentation key={session.id} session={session} token={token} muted={muted} />
                : player.mode === 'signage' ? <SignagePlayback items={player.items ?? []} />
                    : <div className="display-player-message"><h1>{player.name}</h1><p>Ready to present. Select this screen in QS-VC Displays.</p></div>}
        </> : <section className="display-player-message" aria-labelledby="pairing-heading">
            <BrandLogo />
            <h1 id="pairing-heading">Pair this display</h1>
            {formattedCode ? <>
                <p>Open Displays, choose Pair display, and enter this code.</p>
                <output className="display-pairing-code" aria-label={`Pairing code ${player?.code}`}>{formattedCode}</output>
                {player?.expiresAt && <p>Code expires at {new Date(player.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</p>}
            </> : <>
                <p>{expired ? 'This code expired. Generate a new one to connect.' : token ? 'Checking the saved pairing…' : 'Generate a pairing code to connect this screen to QS-VC.'}</p>
                {!token && <button type="button" disabled={waiting} onClick={() => void enroll()}>{waiting ? 'Generating…' : 'Generate pairing code'}</button>}
            </>}
        </section>}
        {disconnected && <p className="display-player-warning" role="status">Disconnected. Trying to reconnect…</p>}
        {error && <p className="display-player-warning" role="alert">{error}</p>}
        <div className="display-player-controls" data-quiet={fullscreen && !showControls}>
            {session && <button type="button" onClick={() => setMuted(value => !value)}>{muted ? 'Enable presentation audio' : 'Mute presentation audio'}</button>}
            {document.fullscreenEnabled && <button type="button" onClick={() => void toggleFullscreen()}>{fullscreen ? 'Exit full screen' : 'Full screen'}</button>}
        </div>
    </main>;
}
