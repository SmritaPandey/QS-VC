import { useRef, useState, type MouseEvent, type ReactNode } from 'react';

export type ExpressionTone = 'chime' | 'pop' | 'sparkle' | 'off';

/**
 * Shared 3D perspective card with subtle cursor-driven specular tilt.
 * Disabled automatically when the user prefers reduced motion or on touch pointers.
 */
export function TiltCard({
    children,
    className = '',
    maxDeg = 3.5,
}: {
    children: ReactNode;
    className?: string;
    maxDeg?: number;
}) {
    const [tilt, setTilt] = useState({ rx: 0, ry: 0, px: 50, py: 50, active: false });

    const handleMove = (event: MouseEvent<HTMLDivElement>) => {
        if (
            typeof window !== 'undefined' &&
            (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
                window.matchMedia?.('(pointer: coarse)').matches)
        ) {
            return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const nx = (event.clientX - rect.left) / rect.width;
        const ny = (event.clientY - rect.top) / rect.height;
        const rx = Math.round(-(ny - 0.5) * maxDeg * 10) / 10;
        const ry = Math.round((nx - 0.5) * maxDeg * 10) / 10;
        setTilt({
            rx,
            ry,
            px: Math.round(nx * 100),
            py: Math.round(ny * 100),
            active: true,
        });
    };

    const reset = () => setTilt({ rx: 0, ry: 0, px: 50, py: 50, active: false });

    return (
        <div
            className={`gov-tilt-card ${className}`.trim()}
            data-tilting={tilt.active ? 'true' : undefined}
            onMouseMove={handleMove}
            onMouseLeave={reset}
            style={
                tilt.active
                    ? ({
                        transform: `perspective(1000px) rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg) translateY(-2px)`,
                        '--tilt-gx': `${tilt.px}%`,
                        '--tilt-gy': `${tilt.py}%`,
                    } as React.CSSProperties)
                    : undefined
            }
        >
            {children}
        </div>
    );
}

/** Plays a soft optional Web Audio feedback tone when triggered by explicit user click. */
export function useExpressionToneCue() {
    const ctxRef = useRef<AudioContext | null>(null);

    return (tone: ExpressionTone) => {
        if (tone === 'off' || typeof window === 'undefined') return;
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        try {
            if (!ctxRef.current) ctxRef.current = new AudioCtx();
            const ctx = ctxRef.current;
            if (ctx.state === 'suspended') void ctx.resume();
            const now = ctx.currentTime;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = tone === 'pop' ? 'triangle' : 'sine';
            if (tone === 'chime') {
                osc.frequency.setValueAtTime(587.33, now);
                osc.frequency.exponentialRampToValueAtTime(880, now + 0.14);
            } else if (tone === 'pop') {
                osc.frequency.setValueAtTime(340, now);
                osc.frequency.exponentialRampToValueAtTime(640, now + 0.08);
            } else {
                osc.frequency.setValueAtTime(740, now);
                osc.frequency.exponentialRampToValueAtTime(1174.66, now + 0.18);
            }
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.linearRampToValueAtTime(0.055, now + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now);
            osc.stop(now + 0.23);
        } catch {
            // Audio context can be blocked by browser policy; degrade silently.
        }
    };
}
