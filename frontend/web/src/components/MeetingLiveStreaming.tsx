import { createPortal } from 'react-dom';
import SelectionInput from './SelectionInput';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getToken } from '../lib/session';
import type { MeetingComposite } from '../lib/meeting-recorder';
import '../styles/meeting-live-streaming.css';

type Provider = 'youtube' | 'facebook';
type Props = {
    container: HTMLElement | null; onClosePanel: () => void; meetingCode: string; isHost: boolean; connected: boolean; e2eeRequired: boolean;
    createComposite: () => MeetingComposite;
    onNotice: (message: string) => void;
    onStreamingChange: (state: { active: boolean; provider: Provider }) => Promise<void>;
};
const API = import.meta.env.VITE_RECORDING_URL || '';
export function supportedBroadcastMime(): string | undefined {
    if (typeof MediaRecorder === 'undefined') return undefined;
    return ['video/webm;codecs=vp8,opus', 'video/webm'].find(type => MediaRecorder.isTypeSupported(type));
}

/** The host explicitly authorizes decoded meeting media to leave for the chosen public platform. */
export default function MeetingLiveStreaming({ container, onClosePanel, meetingCode, isHost, connected, e2eeRequired, createComposite, onNotice, onStreamingChange }: Props) {
    const [providers, setProviders] = useState<Provider[]>([]);
    const [provider, setProvider] = useState<Provider>('youtube');
    const [configured, setConfigured] = useState(false);
    const [checked, setChecked] = useState(false);
    const [configurationAttempt, setConfigurationAttempt] = useState(0);
    const [destination, setDestination] = useState('');
    const [consent, setConsent] = useState(false);
    const [phase, setPhase] = useState<'idle' | 'starting' | 'sending' | 'stopped' | 'error'>('idle');
    const [error, setError] = useState('');
    const resources = useRef<{ socket?: WebSocket; recorder?: MediaRecorder; composite?: MeetingComposite; announced?: Provider; deadline?: number }>({});
    const revision = useRef(0);
    const starting = useRef(false);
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
        setChecked(false); setConfigured(false); setConsent(false); setDestination('');
        if (!isHost || !connected || e2eeRequired) return;
        const controller = new AbortController();
        fetch(`${API}/api/live-streams/${encodeURIComponent(meetingCode)}`, {
            headers: { Authorization: `Bearer ${getToken()}` }, cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        }).then(async response => {
            if (!response.ok) throw new Error();
            const result = await response.json();
            if (controller.signal.aborted) return;
            const choices = Array.isArray(result.providers) ? result.providers.filter((value: string) => value === 'youtube' || value === 'facebook') : [];
            setProviders(choices); if (choices.length) setProvider(choices[0]);
            setConfigured(result.encoderAvailable === true && choices.length > 0); setChecked(true);
        }).catch(() => { if (!controller.signal.aborted) setChecked(true); });
        return () => controller.abort();
    }, [meetingCode, isHost, connected, e2eeRequired, configurationAttempt]);
    useEffect(() => {
        if (!container) {
            setDestination('');
            setConsent(false);
        }
    }, [container]);
    async function start() {
        if (starting.current || phase === 'starting' || phase === 'sending' || !destination.trim() || !consent || !configured || !isHost || !connected || e2eeRequired) return;
        const mimeType = supportedBroadcastMime();
        if (!mimeType) { setError('This browser cannot broadcast WebM video. Use a supported desktop browser.'); return; }
        starting.current = true;
        const currentRevision = ++revision.current;
        setPhase('starting'); setError(''); setDestination(''); setConsent(false);
        const active = () => mounted.current && revision.current === currentRevision;
        try {
            const response = await fetch(`${API}/api/live-streams/${encodeURIComponent(meetingCode)}/session`, {
                method: 'POST', headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ provider, consent: true, destination: destination.trim() }), signal: AbortSignal.timeout(8000),
            });
            if (response.status === 400) {
                if (active()) stop('Paste the full RTMPS URL for the selected provider again and confirm consent to retry.');
                return;
            }
            if (!response.ok) throw new Error('The broadcast could not start. Check host access and the server configuration.');
            const result = await response.json();
            if (!active()) return;
            if (typeof result.ticket !== 'string' || result.socketPath !== '/api/live-streams/socket') throw new Error('Invalid broadcast session.');
            // Await the authorized room-wide indicator before any external media can be sent.
            resources.current.announced = provider;
            await change.current({ active: true, provider });
            if (!active()) { void change.current({ active: false, provider }).catch(() => {}); return; }
            resources.current.deadline = window.setTimeout(() => { if (active()) stop('The broadcast did not start in time. Check the provider configuration.'); }, 20000);
            const url = new URL(API || window.location.origin); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            url.pathname = result.socketPath; url.search = ''; url.hash = '';
            const socket = new WebSocket(url);
            resources.current.socket = socket;
            socket.onopen = () => { if (active()) socket.send(JSON.stringify({ ticket: result.ticket })); else socket.close(); };
            socket.onerror = () => { if (active()) stop('Broadcast connection failed. Your meeting continues.'); };
            socket.onclose = () => { if (active()) stop('Broadcast connection closed. Check the provider dashboard before restarting.'); };
            socket.onmessage = event => {
                if (!active()) return;
                try {
                    const message = JSON.parse(event.data);
                    if (message.status === 'error' || message.status === 'stopped') { stop('Broadcast stopped. Check the provider dashboard.'); return; }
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
        } catch { if (active()) stop('The broadcast could not start. Check host access and try entering the URL again.'); }
        finally { if (active()) starting.current = false; }
    }
    if (!isHost || !container) return null;
    const running = phase === 'starting' || phase === 'sending';
    return createPortal(<section className="meeting-live-streaming" aria-labelledby="live-streaming-title" onKeyDown={event => { if (event.key === 'Escape') onClosePanel(); }}>
        <h3 id="live-streaming-title">Broadcast meeting</h3>
        {e2eeRequired ? <p>Unavailable in end-to-end encrypted meetings.</p> : <>
            <p>Send this meeting’s visible video and audio to your YouTube or Facebook destination. Enter a new RTMPS URL for each broadcast.</p>
            {!checked ? <p role="status">Checking broadcast configuration…</p> : !configured ? <div><p role="status">Broadcast is unavailable. Check that you have recording access and the server encoder is running.</p><button type="button" disabled={!connected} onClick={() => setConfigurationAttempt(value => value + 1)}>Check again</button></div> : <>
                <label htmlFor="meeting-live-provider">Destination<select id="meeting-live-provider" value={provider} disabled={running} onChange={event => { setProvider(event.target.value as Provider); setDestination(''); setConsent(false); }}>{providers.map(value => <option key={value} value={value}>{value === 'youtube' ? 'YouTube' : 'Facebook'}</option>)}</select></label>
                <label>RTMPS URL including stream key
                    <input type="password" aria-describedby="live-streaming-url-help" value={destination} maxLength={2048} autoComplete="off" spellCheck={false} disabled={running}
                        onChange={event => { setDestination(event.target.value); setConsent(false); }} />
                </label>
                <p id="live-streaming-url-help">Paste the secure server URL with your stream key appended. QS-VC clears it when you start.</p>
                <label className="meeting-live-consent"><SelectionInput type="checkbox" checked={consent} disabled={running} onChange={event => setConsent(event.target.checked)} />I have informed participants and authorize sending meeting audio and video to this external provider.</label>
                <button type="button" disabled={!connected || !destination.trim() || !consent || running} onClick={() => { void start(); }}>Start broadcast output</button>
            </>}
            {running && <button type="button" className="meeting-live-stop" onClick={() => { stop(); onNotice('Broadcast output stopped. Check the provider dashboard to confirm its public status.'); }}>Stop broadcast output</button>}
            {phase !== 'idle' && <p role="status">{phase === 'starting' ? 'Starting encoder connection…' : phase === 'sending' ? 'Sending media to the provider. Confirm public visibility in its live dashboard.' : phase === 'stopped' ? 'Broadcast output stopped.' : ''}</p>}
            {error && <p role="alert">{error}</p>}
            <p>The provider may require a separate Go live action. Closing or leaving this meeting stops this browser’s broadcast output.</p>
        </>}
    </section>, container);
}
