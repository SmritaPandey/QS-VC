import { useEffect, useId, useRef, useState } from 'react';

interface Props {
    active: boolean;
    securityCode: string | null;
    participants: number;
    e2eeEnabled?: boolean;
    activeServices?: string[];
}

export default function EncryptionBadge({ active, securityCode, participants, e2eeEnabled = true, activeServices = [] }: Props) {
    const [open, setOpen] = useState(false);
    const panelId = useId();
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!open) return;
        const close = (event: MouseEvent | KeyboardEvent) => {
            if (event instanceof KeyboardEvent ? event.key === 'Escape' : !ref.current?.contains(event.target as Node)) setOpen(false);
        };
        document.addEventListener('mousedown', close); document.addEventListener('keydown', close);
        return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', close); };
    }, [open]);

    const state = !e2eeEnabled ? 'standard' : active ? 'on' : 'pending';
    const chipLabel = !e2eeEnabled
        ? (activeServices.length ? `Standard · ${activeServices[0]}` : 'Standard encryption')
        : active ? 'End-to-end encrypted' : 'Encrypting…';
    const chipTitle = !e2eeEnabled
        ? 'Transport encryption is active (server services enabled)'
        : active ? 'Quantum-safe end-to-end encryption is on' : 'Setting up end-to-end encryption…';

    return <div className="qs-e2ee" ref={ref} data-state={state}>
        <button type="button" className="qs-e2ee-chip" aria-label={`${chipLabel}. Show encryption details`} aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(v => !v)}
            title={chipTitle}>
            <span className="mi mi-sm" aria-hidden="true">{!e2eeEnabled ? 'shield' : active ? 'lock' : 'lock_clock'}</span>
            <span className="qs-e2ee-label">{chipLabel}</span>
        </button>
        {open && <div className="qs-e2ee-panel" id={panelId} role="dialog" aria-label="Encryption details">
            {e2eeEnabled ? (
                <>
                    <h2><span className="mi" aria-hidden="true">verified_user</span> Quantum-safe end-to-end encryption</h2>
                    <p>{active
                        ? 'End-to-end encryption protects this meeting’s audio, video and screen sharing. It uses post-quantum algorithms standardised in NIST FIPS 203 and 204.'
                        : 'End-to-end encryption is being prepared. Wait for the security code before checking the meeting.'}</p>
                    <p>Captions, translations and transcripts can be read by the meeting service. If you allow server transcription, its processor also receives a copy of your microphone audio.</p>
                    <dl>
                        <div><dt>Key exchange</dt><dd>ML-KEM-1024 / ML-DSA-87</dd></div>
                        <div><dt>Participants</dt><dd>{participants}</dd></div>
                    </dl>
                    <div className="qs-e2ee-code">
                        <span>Security code</span>
                        <strong aria-live="polite">{securityCode || '…'}</strong>
                    </div>
                    <p className="qs-e2ee-hint">Compare this code with the other participants. It rotates automatically whenever someone joins or leaves. If the codes differ, pause before sharing anything sensitive.</p>
                </>
            ) : (
                <>
                    <h2><span className="mi" aria-hidden="true">shield</span> Standard transport encryption</h2>
                    <p>This meeting uses encrypted transport (TLS 1.3 and DTLS-SRTP) rather than strict client-side end-to-end encryption, allowing authorised server services to participate.</p>
                    <dl>
                        <div><dt>Participants</dt><dd>{participants}</dd></div>
                        <div><dt>Server services</dt><dd>{activeServices.length ? activeServices.join(', ') : 'None active right now'}</dd></div>
                    </dl>
                    <p className="qs-e2ee-hint">Server features (cloud recording, YouTube/Facebook broadcast, room-device bridges, and shared whiteboard) can read meeting media while active.</p>
                </>
            )}
        </div>}
    </div>;
}
