import { useEffect, useRef, useState } from 'react';
import {
    displayRequest, gatheredDescription, photoPresentation, presentationRelays, type Presentation,
} from './displays';

type ActivePresentation = {
    displayId: string;
    controller: AbortController;
    sessionId?: string;
    stream?: MediaStream;
    peer?: RTCPeerConnection;
    timer?: number;
};

export function useDisplayPresentation(token: string) {
    const current = useRef<ActivePresentation>();
    const [status, setStatus] = useState<{ displayId: string; phase: 'starting' | 'live' } | null>(null);
    const [error, setError] = useState('');

    function release(run: ActivePresentation) {
        run.controller.abort();
        window.clearTimeout(run.timer);
        run.peer?.close();
        run.stream?.getTracks().forEach(track => track.stop());
        if (run.sessionId) {
            void displayRequest(`/${run.displayId}/presentation?id=${encodeURIComponent(run.sessionId)}`, token, { method: 'DELETE', keepalive: true }).catch(() => undefined);
        }
    }

    useEffect(() => () => {
        if (current.current) {
            release(current.current);
            current.current = undefined;
        }
    // The cleanup must retain the token used to create the session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [token]);

    function stop(message = '') {
        const run = current.current;
        if (!run) return;
        current.current = undefined;
        release(run);
        setStatus(null);
        setError(message);
    }

    async function start(displayId: string, photo?: File) {
        if (current.current) return;
        setError('');
        if (typeof RTCPeerConnection !== 'function' || (!photo && typeof navigator.mediaDevices?.getDisplayMedia !== 'function')) {
            setError('Screen sharing is unavailable here. Use a supported desktop browser or present a photo.');
            return;
        }
        const run: ActivePresentation = { displayId, controller: new AbortController() };
        current.current = run;
        const { signal } = run.controller;
        setStatus({ displayId, phase: 'starting' });
        try {
            const stream = photo
                ? await photoPresentation(photo, signal)
                : await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
            run.stream = stream;
            if (signal.aborted) {
                stream.getTracks().forEach(track => track.stop());
                return;
            }
            stream.getVideoTracks()[0]?.addEventListener('ended', () => { if (current.current === run) stop(); }, { once: true });
            const iceServers = await presentationRelays(token, signal);
            signal.throwIfAborted();
            const peer = new RTCPeerConnection({ iceServers });
            run.peer = peer;
            peer.onconnectionstatechange = () => {
                if (current.current !== run) return;
                if (peer.connectionState === 'connected') setStatus({ displayId, phase: 'live' });
                if (peer.connectionState === 'failed') stop('The display connection failed. Check the network and try again.');
            };
            stream.getTracks().forEach(track => peer.addTrack(track, stream));
            await peer.setLocalDescription(await peer.createOffer());
            const offer = await gatheredDescription(peer, signal);
            const result = await displayRequest<{ id: string }>(`/${displayId}/presentation`, token, {
                method: 'POST', body: JSON.stringify({ offer }),
            });
            run.sessionId = result.id;
            if (signal.aborted) { release(run); return; }

            const deadline = Date.now() + 25000;
            let failedPolls = 0;
            let disconnectedAt = 0;
            async function poll() {
                try {
                    const { session } = await displayRequest<{ session: Presentation | null }>(
                        `/${displayId}/presentation?id=${encodeURIComponent(result.id)}`, token, { signal },
                    );
                    if (signal.aborted) return;
                    if (session?.id !== result.id) { stop('This presentation ended on the display.'); return; }
                    if (session.answer && !peer.remoteDescription) await peer.setRemoteDescription(session.answer);
                    failedPolls = 0;
                } catch {
                    if (signal.aborted) return;
                    if (++failedPolls >= 3) { stop('The display is no longer reachable. Try again when it reconnects.'); return; }
                }
                if (peer.connectionState === 'disconnected') {
                    disconnectedAt ||= Date.now();
                    setStatus({ displayId, phase: 'starting' });
                    if (Date.now() - disconnectedAt > 15000) { stop('The display lost its connection. Start a new presentation to reconnect.'); return; }
                } else {
                    disconnectedAt = 0;
                }
                if (Date.now() >= deadline && !['connected', 'disconnected'].includes(peer.connectionState)) {
                    stop('The display did not connect. Make sure its player is open and try again.');
                    return;
                }
                if (!signal.aborted) run.timer = window.setTimeout(poll, peer.connectionState === 'connected' ? 4500 : 1100);
            }
            void poll();
        } catch (cause) {
            if (signal.aborted) return;
            stop(cause instanceof DOMException && cause.name === 'NotAllowedError'
                ? 'Screen sharing was cancelled or blocked by the browser.'
                : cause instanceof Error ? cause.message : 'Could not start the presentation.');
        }
    }

    return { start, stop, status, error };
}
