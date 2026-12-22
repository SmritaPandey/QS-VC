import { useEffect, useRef, useState } from 'react';
import { drawNetwork } from './intranet-scene';
import '../styles/intranet.css';

const steps = [
    ['Install', 'Install QS-VC on your Linux server.'],
    ['Configure', 'Set up your organisation’s workspace address.'],
    ['Connect', 'Share the address with your team.'],
    ['Meet', 'Open the workspace and start a meeting.'],
];

type Props = { selected: string; access?: { workspaceUrl: string; onlineDemo: boolean } };

export default function IntranetHero({ selected, access }: Props) {
    const canvas = useRef<HTMLCanvasElement>(null);
    const [step, setStep] = useState(0);
    const [paused, setPaused] = useState(false);
    const [still, setStill] = useState(false);
    const [fallback, setFallback] = useState(false);
    const target = useRef(0);
    const select = (n: number) => { target.current = n; setStep(n); };

    useEffect(() => {
        const media = matchMedia('(prefers-reduced-motion: reduce)');
        const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
        const update = () => setStill(media.matches || !!connection?.saveData);
        update();
        media.addEventListener('change', update);
        return () => media.removeEventListener('change', update);
    }, []);

    useEffect(() => {
        const el = canvas.current;
        if (!el) return;
        const ctx = el.getContext('2d');
        const cache = document.createElement('canvas');
        const layer = cache.getContext('2d');
        if (!ctx || !layer || !layer.roundRect) { setFallback(true); return; }

        const moving = !paused && !still;
        let visible = false, frame = 0, dirty = true, lastTime = 0, time = 0;
        let stage = target.current, desired = stage, from = stage, started = 0;
        let yaw = 0, pitch = 0, dx = 0, dy = 0;
        let packets: ReturnType<typeof drawNetwork>;
        const paint = (now: number) => {
            frame = 0;
            if (!visible || document.hidden) return;
            if (lastTime) time += Math.min(60, now - lastTime);
            lastTime = now;
            if (target.current !== desired) {
                from = stage;
                desired = target.current;
                started = now;
            }
            const next = desired + (from - desired) * Math.pow(1 - Math.min(1, (now - started) / 650), 3);
            if (Math.abs(dx - yaw) + Math.abs(dy - pitch) > .0005 || stage !== next) {
                yaw += (dx - yaw) * .12;
                pitch += (dy - pitch) * .12;
                stage = next;
                dirty = true;
            }
            if (dirty) {
                layer.resetTransform();
                layer.clearRect(0, 0, cache.width, cache.height);
                packets = drawNetwork(layer, stage, yaw, pitch, document.documentElement.dataset.theme === 'dark', selected);
                dirty = false;
            }
            ctx.resetTransform();
            ctx.clearRect(0, 0, el.width, el.height);
            ctx.drawImage(cache, 0, 0);
            packets(ctx, time);
            if (moving) frame = requestAnimationFrame(paint);
        };
        function refresh() {
            dirty = true;
            if (!frame && visible && !document.hidden) frame = requestAnimationFrame(paint);
        }
        const size = new ResizeObserver(() => {
            const ratio = Math.min(devicePixelRatio, el.clientWidth < 480 ? 1.5 : 2);
            cache.width = el.width = Math.max(1, Math.round(el.clientWidth * ratio));
            cache.height = el.height = Math.max(1, Math.round(el.clientHeight * ratio));
            refresh();
        });
        size.observe(el);
        const watch = new IntersectionObserver(([entry]) => {
            visible = entry.isIntersecting;
            lastTime = 0;
            refresh();
        });
        watch.observe(el);
        const theme = new MutationObserver(refresh);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        function point(event: PointerEvent) {
            if (!moving || event.pointerType !== 'mouse') return;
            dx = (event.offsetX / el!.clientWidth - .5) * .10;
            dy = (.5 - event.offsetY / el!.clientHeight) * .07;
        }
        function center() { dx = dy = 0; }
        function followScroll() {
            if (!moving) return;
            const rect = el!.getBoundingClientRect();
            if (rect.bottom < 0 || rect.top > innerHeight) return;
            const end = Math.min(rect.height * .42, innerHeight * .22);
            const begin = Math.min(rect.top + window.scrollY, innerHeight * .60, rect.height * .40);
            const next = Math.max(0, Math.min(3, Math.round(3 * (begin - rect.top) / (begin + end))));
            if (target.current !== next) select(next);
        }
        el.addEventListener('pointermove', point);
        el.addEventListener('pointerleave', center);
        window.addEventListener('scroll', followScroll, { passive: true });
        document.addEventListener('visibilitychange', refresh);
        return () => {
            cancelAnimationFrame(frame);
            size.disconnect(); watch.disconnect(); theme.disconnect();
            el.removeEventListener('pointermove', point);
            el.removeEventListener('pointerleave', center);
            window.removeEventListener('scroll', followScroll);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, [paused, still, selected, (paused || still) ? step : null]);

    return <section className="ip-hero" aria-labelledby="ip-title">
        <div className="ip-wrap ip-hero-grid">
            <div className="ip-copy">
                <h1 id="ip-title">Your meetings. <span>Your infrastructure.</span></h1>
                <p>Run QS-VC on your organisation’s Linux server and join from a browser or desktop app.</p>
                <div className="ip-actions">
                    <a href="#server" className="ip-btn" onClick={() => select(0)}>Set up a server<span className="mi" aria-hidden="true">arrow_downward</span></a>
                    <a href="#join" className="ip-btn ip-secondary" onClick={() => select(2)}>Join from your device<span className="mi" aria-hidden="true">devices</span></a>
                </div>
                {access && <a href={access.workspaceUrl} className="ip-link ip-approved" rel="noreferrer">
                    {access.onlineDemo ? 'Open online test workspace' : 'Open workspace'}
                    <span className="mi" aria-hidden="true">north_east</span>
                </a>}
            </div>
            <figure className="ip-scene">
                {fallback ? <div className="ip-diagram" aria-hidden="true">
                    {['domain','dns','devices','videocam'].map(symbol=><span key={symbol} className="mi">{symbol}</span>)}
                </div> : <canvas ref={canvas} aria-hidden="true" width="680" height="476" />}
                <figcaption>Illustrative network
                    {!fallback && !still && <button type="button" aria-label={paused ? 'Resume animation' : 'Pause animation'} onClick={() => setPaused(value => !value)}>
                        <span className="mi" aria-hidden="true">{paused ? 'play_arrow' : 'pause'}</span>
                    </button>}
                </figcaption>
            </figure>
            <div className="ip-stages" role="group" aria-label="How on-premises meetings work">
                {steps.map(([name, description], i) => <button type="button" key={name} aria-pressed={step === i} onClick={() => select(i)}>
                    <span className="ip-index">0{i+1}</span>
                    <span className="ip-stage-name">{name}</span>
                    <span className="ip-stage-caption">{description}</span>
                </button>)}
            </div>
        </div>
    </section>;
}
