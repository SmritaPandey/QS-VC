import { useEffect, useRef } from 'react';
import globePoster from '../styles/qsvc-hero-ambient-poster.webp';

type Dot = { x: number; y: number; color: [number, number, number]; lightColor: [number, number, number] };

function buildFibonacciSphere(count: number): Dot[] {
    const dots: Dot[] = [];
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    const cx = 250, cy = 170, radius = 126;
    const tilt = 0.28;
    for (let i = 0; i < count; i++) {
        const yUnit = 1 - (i / Math.max(1, count - 1)) * 2;
        const rSlice = Math.sqrt(Math.max(0, 1 - yUnit * yUnit));
        const theta = goldenAngle * i;
        const x3 = Math.cos(theta) * rSlice;
        const z3 = Math.sin(theta) * rSlice;
        // Slight axial tilt for 3D perspective depth
        const yTilted = yUnit * Math.cos(tilt) - z3 * Math.sin(tilt);
        const zTilted = yUnit * Math.sin(tilt) + z3 * Math.cos(tilt);
        const depth = (zTilted + 1) * 0.5; // 0 (back) .. 1 (front)
        const isRing = Math.abs(yUnit) < 0.08 || Math.abs(x3) < 0.07;
        const darkColor: [number, number, number] = isRing
            ? [Math.round(80 + depth * 60), Math.round(195 + depth * 45), Math.round(180 + depth * 40)]
            : [Math.round(28 + depth * 52), Math.round(108 + depth * 95), Math.round(126 + depth * 82)];
        const lightColor: [number, number, number] = isRing
            ? [Math.round(14 + (1 - depth) * 24), Math.round(92 + depth * 34), Math.round(104 + depth * 36)]
            : [Math.round(45 + (1 - depth) * 85), Math.round(115 + (1 - depth) * 55), Math.round(128 + (1 - depth) * 52)];
        dots.push({
            x: cx + x3 * radius,
            y: cy + yTilted * radius,
            color: darkColor,
            lightColor,
        });
    }
    return dots;
}

function toLightRgb(r: number, g: number, b: number): [number, number, number] {
    // Source brand white ring dots become deep oceanic navy in light theme so they remain crisp on frosted aqua glass.
    if (r > 215 && g > 215 && b > 215) return [13, 46, 62];
    if (r > 190 && g > 140 && b < 110) return [176, 108, 12]; // rich amber highlight
    return [Math.max(0, Math.round(r * 0.72)), Math.max(42, Math.round(g * 0.78)), Math.max(54, Math.round(b * 0.82))];
}

export default function DotGlobe() {
    const host = useRef<HTMLDivElement>(null);
    const canvas = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const element = host.current, surface = canvas.current, context = surface?.getContext('2d');
        if (!element || !surface || !context) return;
        let disposed = false, frame = 0, camera: Dot[] = [], globe: Dot[] = [];
        const reduced = matchMedia('(prefers-reduced-motion: reduce)');
        const saveData = Boolean((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData);
        const pointer = { x: -1000, y: -1000 };
        const startTime = performance.now();

        const isDarkTheme = () => document.documentElement.dataset.theme === 'dark';

        const sample = (source: string, isGlobe: boolean) => new Promise<Dot[]>((resolve, reject) => {
            const image = new Image();
            image.onload = () => {
                const probe = document.createElement('canvas'); probe.width = 500; probe.height = 340;
                const ctx = probe.getContext('2d'); if (!ctx) return reject();
                const scale = Math.min(500 / image.width, 340 / image.height) * (isGlobe ? .92 : .84);
                const w = image.width * scale, h = image.height * scale;
                ctx.drawImage(image, (500 - w) / 2, (340 - h) / 2, w, h);
                try {
                    const pixels = ctx.getImageData(0, 0, 500, 340).data, dots: Dot[] = [];
                    for (let y = 4; y < 340; y += 5) for (let x = 4; x < 500; x += 5) {
                        const i = (y * 500 + x) * 4;
                        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
                        if (pixels[i + 3] > 100 && (!isGlobe || Math.min(r, g, b) < 225)) {
                            dots.push({ x, y, color: [r, g, b], lightColor: toLightRgb(r, g, b) });
                        }
                    }
                    resolve(dots);
                } catch { reject(); }
            };
            image.onerror = reject; image.src = source;
        });

        const draw = (now = performance.now()) => {
            frame = 0;
            const rect = element.getBoundingClientRect();
            if (rect.bottom < 0 || rect.top > innerHeight || !camera.length || !globe.length) return;
            // Single calm breathing loop between PQC camera core and 3D lattice globe (paused in reduced motion).
            const cycle = ((now - startTime) % 9000) / 9000;
            const wave = cycle < 0.28 ? 0 : cycle < 0.5 ? (cycle - 0.28) / 0.22 : cycle < 0.78 ? 1 : 1 - (cycle - 0.78) / 0.22;
            const currentT = reduced.matches || saveData ? 0 : wave;

            const t = currentT * currentT * (3 - 2 * currentT);
            element.style.setProperty('--globe-reveal', String(Math.max(0, (currentT - .92) / .08)));
            element.style.setProperty('--morph-progress', String(currentT));

            const ratio = Math.min(devicePixelRatio || 1, 2), w = Math.round(rect.width * ratio), h = Math.round(rect.height * ratio);
            if (surface.width !== w || surface.height !== h) { surface.width = w; surface.height = h; }
            context.setTransform(w / 500, 0, 0, h / 340, 0, 0);
            context.clearRect(0, 0, 500, 340);

            const dark = isDarkTheme();
            camera.forEach((p, i) => {
                const q = globe[Math.floor(i / camera.length * globe.length)];
                let x = p.x + (q.x - p.x) * t, y = p.y + (q.y - p.y) * t;
                const dx = x - pointer.x, dy = y - pointer.y, d = Math.hypot(dx, dy);
                if (!reduced.matches && !saveData && d < 65 && d > 0) {
                    const push = (1 - d / 65) * 12;
                    x += dx / d * push;
                    y += dy / d * push;
                }
                const c0 = dark ? p.color : p.lightColor;
                const c1 = dark ? q.color : q.lightColor;
                context.fillStyle = `rgb(${c0.map((c, n) => Math.round(c + (c1[n] - c) * t)).join(',')})`;
                context.beginPath(); context.arc(x, y, 1.85, 0, Math.PI * 2); context.fill();
            });

            if (!reduced.matches && !saveData) {
                schedule();
            }
        };

        const schedule = () => { if (!frame && !document.hidden) frame = requestAnimationFrame(draw); };

        Promise.all([sample('/qsvc-brand-mark.svg', false)]).then(([a]) => {
            if (disposed || !a.length) return;
            camera = a;
            globe = buildFibonacciSphere(a.length);
            element.dataset.canvasReady = 'true';
            schedule();
        }).catch(() => {});

        if (saveData) element.closest('.cipher-hero')?.setAttribute('data-save-data', 'true');
        const move = (event: PointerEvent) => {
            if (event.pointerType === 'touch') return;
            const r = element.getBoundingClientRect();
            pointer.x = (event.clientX - r.left) / r.width * 500;
            pointer.y = (event.clientY - r.top) / r.height * 340;
            schedule();
        };
        const leave = () => { pointer.x = pointer.y = -1000; schedule(); };
        const resize = new ResizeObserver(schedule); resize.observe(element);
        const themeObserver = new MutationObserver(schedule);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        addEventListener('scroll', schedule, { passive: true });
        element.addEventListener('pointermove', move);
        element.addEventListener('pointerleave', leave);
        reduced.addEventListener('change', schedule);
        document.addEventListener('visibilitychange', schedule);
        return () => {
            disposed = true;
            cancelAnimationFrame(frame);
            resize.disconnect();
            themeObserver.disconnect();
            removeEventListener('scroll', schedule);
            element.removeEventListener('pointermove', move);
            element.removeEventListener('pointerleave', leave);
            reduced.removeEventListener('change', schedule);
            document.removeEventListener('visibilitychange', schedule);
        };
    }, []);

    return (
        <div className="dot-globe" ref={host} aria-hidden="true">
            <img className="dot-camera-fallback" src="/qsvc-brand-mark.svg" alt="" />
            <canvas ref={canvas} />
            <img className="dot-globe-static-end" src={globePoster} alt="" />
        </div>
    );
}
